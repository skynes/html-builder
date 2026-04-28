const fs = require('fs');
const path = require('path');
const axios = require('axios');
const mime = require('mime-types');

const DEFAULT_INPUT = path.join(__dirname, 'input.html');
const DEFAULT_OUTPUT = path.join(__dirname, 'dist', 'bundle.html');
const DEFAULT_TARGET = 'default';
const SKIP_INLINE_PATTERNS = [];

let sourceHtmlPath = DEFAULT_INPUT;

function shouldSkipInline(url) {
    return SKIP_INLINE_PATTERNS.some((pattern) => url.includes(pattern));
}

function parseArgs() {
    const args = process.argv.slice(2);
    const options = {
        input: DEFAULT_INPUT,
        output: DEFAULT_OUTPUT,
        config: null,
        target: DEFAULT_TARGET
    };

    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--input' && args[i + 1]) {
            options.input = path.resolve(args[i + 1]);
            i++;
        } else if (args[i] === '--output' && args[i + 1]) {
            options.output = path.resolve(args[i + 1]);
            i++;
        } else if (args[i] === '--config' && args[i + 1]) {
            options.config = path.resolve(args[i + 1]);
            i++;
        } else if (args[i] === '--target' && args[i + 1]) {
            options.target = args[i + 1];
            i++;
        } else if (args[i] === '--help') {
            printHelp();
            process.exit(0);
        }
    }

    return options;
}

function printHelp() {
    console.log('HTML Bundle Builder');
    console.log('');
    console.log('Usage:');
    console.log('  node build.js [--input <path>] [--output <path>]');
    console.log('  node build.js --config <file> [--target <name|all>]');
    console.log('');
    console.log('Defaults:');
    console.log(`  --input  ${DEFAULT_INPUT}`);
    console.log(`  --output ${DEFAULT_OUTPUT}`);
    console.log(`  --target ${DEFAULT_TARGET}`);
}

function resolveConfigPath(configDir, value) {
    if (!value) return value;
    return path.isAbsolute(value) ? value : path.resolve(configDir, value);
}

function loadBuildConfig(configPath) {
    if (!fs.existsSync(configPath)) {
        console.error('[BUILD FATAL] Config file not found:', configPath);
        process.exit(1);
    }

    let parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (err) {
        console.error('[BUILD FATAL] Failed to parse config JSON:', err.message);
        process.exit(1);
    }

    const configDir = path.dirname(configPath);
    const resolved = {
        input: parsed.input ? resolveConfigPath(configDir, parsed.input) : null,
        targets: {}
    };

    if (parsed.targets && typeof parsed.targets === 'object') {
        for (const [name, targetPath] of Object.entries(parsed.targets)) {
            resolved.targets[name] = resolveConfigPath(configDir, targetPath);
        }
    }

    return resolved;
}

function minifyHtmlSafe(html) {
    const blockRe = /<(script|style|pre|textarea)\b[\s\S]*?<\/\1>/gi;
    let out = '';
    let last = 0;
    let match;

    while ((match = blockRe.exec(html)) !== null) {
        const outside = html.slice(last, match.index);
        out += outside.replace(/>\s+</g, '><');
        out += match[0];
        last = blockRe.lastIndex;
    }

    out += html.slice(last).replace(/>\s+</g, '><');
    return out.trim();
}

function extractBaseHref(html) {
    const match = html.match(/<base\s[^>]*href\s*=\s*['"]([^'"]+)['"][^>]*>/i);
    return match ? match[1] : null;
}

function getAttr(tag, name) {
    const re = new RegExp(name + '\\s*=\\s*["\']([^"\']+)["\']', 'i');
    const match = tag.match(re);
    return match ? match[1] : null;
}

function hasBoolAttr(tag, name) {
    const re = new RegExp('\\b' + name + '\\b', 'i');
    return re.test(tag);
}

function hasAttr(tag, name) {
    const re = new RegExp('\\b' + name + '\\s*=\\s*', 'i');
    return re.test(tag);
}

function escapeHtmlAttr(value) {
    return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function looksLikeFile(str) {
    return /\.(svg|png|jpe?g|gif|mp[34]|webm|woff2?|ttf|otf|wav|mp3|webp|avif)$/i.test(str) || /^https?:\/\//i.test(str);
}

async function fetchAsBuffer(url) {
    const res = await axios.get(url, { responseType: 'arraybuffer' });
    const buffer = Buffer.from(res.data);
    const mimeType = res.headers['content-type'] || mime.lookup(url) || 'application/octet-stream';
    return { buffer, mimeType };
}

async function fileToDataUrl(filepathOrUrl, baseHref) {
    if (shouldSkipInline(filepathOrUrl)) {
        console.log('[SKIP INLINE RESOURCE]', filepathOrUrl);
        return filepathOrUrl;
    }

    if (!filepathOrUrl || /^data:/i.test(filepathOrUrl) || /^about:/i.test(filepathOrUrl) || /^#/.test(filepathOrUrl)) {
        return filepathOrUrl;
    }

    if (/^https?:\/\//i.test(filepathOrUrl)) {
        try {
            console.log('[INLINING RESOURCE][URL]', filepathOrUrl);
            const { buffer, mimeType } = await fetchAsBuffer(filepathOrUrl);
            return `data:${mimeType};base64,${buffer.toString('base64')}`;
        } catch (e) {
            console.warn('[ERROR RESOURCE]', filepathOrUrl, e.message);
            return filepathOrUrl;
        }
    }

    if (baseHref && /^https?:\/\//i.test(baseHref)) {
        try {
            const asUrl = new URL(filepathOrUrl, baseHref).href;
            console.log('[INLINING RESOURCE][URL via <base>]', asUrl);
            const { buffer, mimeType } = await fetchAsBuffer(asUrl);
            return `data:${mimeType};base64,${buffer.toString('base64')}`;
        } catch (e) {
            console.warn('[ERROR RESOURCE]', filepathOrUrl, 'via <base>', baseHref, e.message);
            return filepathOrUrl;
        }
    }

    let absPath = filepathOrUrl;
    try {
        if (baseHref && (path.isAbsolute(baseHref) || /^[a-zA-Z]:[\\/]/.test(baseHref))) {
            absPath = path.resolve(baseHref, filepathOrUrl);
        } else if (!path.isAbsolute(filepathOrUrl)) {
            absPath = path.resolve(path.dirname(sourceHtmlPath), filepathOrUrl);
        }

        if (!fs.existsSync(absPath)) {
            throw new Error(`ENOENT: ${absPath}`);
        }

        console.log('[INLINING RESOURCE][FILE]', absPath);
        const buffer = fs.readFileSync(absPath);
        const mimeType = mime.lookup(absPath) || 'application/octet-stream';
        return `data:${mimeType};base64,${buffer.toString('base64')}`;
    } catch (e) {
        console.warn('[ERROR RESOURCE]', absPath, e.message);
        return filepathOrUrl;
    }
}

async function rewriteCssUrls(cssCode, cssOrigin, baseHref) {
    const urlRe = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
    let last = 0;
    let out = '';
    let match;

    const originIsHttp = cssOrigin && /^https?:\/\//i.test(cssOrigin);
    const originDir = cssOrigin ? (originIsHttp ? cssOrigin : path.dirname(cssOrigin)) : null;
    const baseIsHttp = baseHref && /^https?:\/\//i.test(baseHref);

    while ((match = urlRe.exec(cssCode)) !== null) {
        out += cssCode.slice(last, match.index);
        const quote = match[1] || '"';
        const origUrl = (match[2] || '').trim();

        if (!origUrl || /^data:|^about:|^#/.test(origUrl)) {
            out += match[0];
            last = urlRe.lastIndex;
            continue;
        }

        let resolved = origUrl;
        try {
            if (/^https?:\/\//i.test(origUrl)) {
                resolved = origUrl;
            } else if (originIsHttp) {
                resolved = new URL(origUrl, originDir).href;
            } else if (baseIsHttp) {
                resolved = new URL(origUrl, baseHref).href;
            } else if (originDir) {
                resolved = path.resolve(originDir, origUrl);
            }
        } catch (_) {}

        let inlined = resolved;
        if (looksLikeFile(resolved)) {
            inlined = await fileToDataUrl(resolved, baseHref);
        }
        out += `url(${quote}${inlined}${quote})`;
        last = urlRe.lastIndex;
    }

    out += cssCode.slice(last);
    return out;
}

async function inlineExternalCSS(html, baseHref) {
    const linkRe = /<link\b[^>]*>/gi;
    let outHtml = html;
    const matches = [...html.matchAll(linkRe)];
    const baseIsHttp = baseHref && /^https?:\/\//i.test(baseHref);

    for (const match of matches) {
        const full = match[0];
        const rel = getAttr(full, 'rel');
        if (!rel || !/\bstylesheet\b/i.test(rel)) continue;

        const href = getAttr(full, 'href');
        if (!href || shouldSkipInline(href)) continue;

        let cssCode = '';
        let cssOrigin = null;
        try {
            let resourceRef = href;
            let isHttp = /^https?:\/\//i.test(href);
            if (!isHttp && baseIsHttp) {
                resourceRef = new URL(href, baseHref).href;
                isHttp = true;
            }

            console.log('[INLINING CSS]', resourceRef);
            if (isHttp) {
                const res = await axios.get(resourceRef);
                cssCode = String(res.data);
                cssOrigin = resourceRef;
            } else {
                const cssPath = path.isAbsolute(href) ? href : path.join(path.dirname(sourceHtmlPath), href);
                cssCode = fs.readFileSync(cssPath, 'utf8');
                cssOrigin = cssPath;
            }
        } catch (e) {
            console.warn('[ERROR CSS]', href, e.message);
            continue;
        }

        cssCode = await rewriteCssUrls(cssCode, cssOrigin, baseHref);
        const cssSize = Buffer.byteLength(cssCode, 'utf8');
        const maxCssInlineSize = 100 * 1024;
        const hasCssHazards =
            /@import/i.test(cssCode) ||
            /expression\s*\(/i.test(cssCode) ||
            /javascript:/i.test(cssCode) ||
            /data:\s*text\/html/i.test(cssCode) ||
            cssSize > maxCssInlineSize;

        if (hasCssHazards) {
            console.log('[SKIP CSS INLINE]', href);
            continue;
        }

        cssCode = cssCode.replace(/<\/style/gi, '<\\/style').replace(/<!--/g, '<\\!--').replace(/-->/g, '--\\>');

        const media = getAttr(full, 'media');
        const id = getAttr(full, 'id');
        const nonce = getAttr(full, 'nonce');

        let open = '<style';
        if (media) open += ` media="${escapeHtmlAttr(media)}"`;
        if (id) open += ` id="${escapeHtmlAttr(id)}"`;
        if (nonce) open += ` nonce="${escapeHtmlAttr(nonce)}"`;
        open += '>';

        const styleBlock = `${open}\n${cssCode}\n</style>`;
        outHtml = outHtml.replace(full, styleBlock);
    }

    return outHtml;
}

function containsHtmlHazardsForInline(js) {
    return (
        /<\/script/i.test(js) ||
        /<\/link/i.test(js) ||
        /<script\b/i.test(js) ||
        /<!--|-->|<!\[CDATA\[|\]\]>/i.test(js) ||
        /document\.write\s*\(/i.test(js) ||
        /innerHTML\s*=/i.test(js) ||
        /outerHTML\s*=/i.test(js) ||
        /insertAdjacentHTML/i.test(js) ||
        /createElement\s*\(\s*['"]script['"]/i.test(js) ||
        /createElement\s*\(\s*['"]style['"]/i.test(js) ||
        /eval\s*\(/i.test(js) ||
        /Function\s*\(/i.test(js) ||
        /\$\{.*\}/.test(js) ||
        /`.*<.*`/.test(js)
    );
}

async function inlineExternalScripts(html, baseHref) {
    const scriptRe = /<script\b([^>]*)\bsrc=['"]([^'"]+)['"]([^>]*)>\s*<\/script>/gi;
    let outHtml = html;
    const matches = [...html.matchAll(scriptRe)];
    const baseIsHttp = baseHref && /^https?:\/\//i.test(baseHref);

    for (const match of matches) {
        const full = match[0];
        const attrsLeft = match[1] || '';
        const src = match[2];
        const attrsRight = match[3] || '';
        const allAttrs = `${attrsLeft} ${attrsRight}`.trim();

        const type = getAttr(allAttrs, 'type');
        const nonce = getAttr(allAttrs, 'nonce');
        const id = getAttr(allAttrs, 'id');
        const asyncAttr = hasBoolAttr(allAttrs, 'async');
        const deferAttr = hasBoolAttr(allAttrs, 'defer');
        const nomoduleAttr = hasBoolAttr(allAttrs, 'nomodule');
        const dataNoInline = hasBoolAttr(allAttrs, 'data-no-inline');
        const integrityAttr = hasAttr(allAttrs, 'integrity');

        if (
            dataNoInline ||
            shouldSkipInline(src) ||
            asyncAttr ||
            deferAttr ||
            nomoduleAttr ||
            integrityAttr ||
            (type && /module|importmap/i.test(type)) ||
            /^data:/i.test(src)
        ) {
            continue;
        }

        let scriptCode = '';
        try {
            let resourceRef = src;
            let isHttp = /^https?:\/\//i.test(src);
            if (!isHttp && baseIsHttp) {
                resourceRef = new URL(src, baseHref).href;
                isHttp = true;
            }

            console.log('[INLINING JS]', resourceRef);
            if (isHttp) {
                const res = await axios.get(resourceRef);
                scriptCode = String(res.data);
            } else {
                const localPath = path.isAbsolute(src) ? src : path.join(path.dirname(sourceHtmlPath), src);
                scriptCode = fs.readFileSync(localPath, 'utf8');
            }
        } catch (e) {
            console.warn('[ERROR JS]', src, e.message);
            continue;
        }

        const scriptSize = Buffer.byteLength(scriptCode, 'utf8');
        const maxInlineSize = 50 * 1024;

        if (containsHtmlHazardsForInline(scriptCode) || scriptSize > maxInlineSize) {
            const base64 = Buffer.from(scriptCode, 'utf8').toString('base64');
            let open = '<script';
            if (type) open += ` type="${escapeHtmlAttr(type)}"`;
            if (id) open += ` id="${escapeHtmlAttr(id)}"`;
            if (nonce) open += ` nonce="${escapeHtmlAttr(nonce)}"`;
            open += ` src="data:application/javascript;base64,${base64}">`;
            outHtml = outHtml.replace(full, `${open}</script>`);
            continue;
        }

        scriptCode = scriptCode
            .replace(/<\/script/gi, '<\\/script')
            .replace(/<\/style/gi, '<\\/style')
            .replace(/<!--/g, '<\\!--')
            .replace(/-->/g, '--\\>')
            .replace(/<!\[CDATA\[/gi, '<\\![CDATA[')
            .replace(/\]\]>/g, ']\\]>');

        let open = '<script';
        if (type) open += ` type="${escapeHtmlAttr(type)}"`;
        if (id) open += ` id="${escapeHtmlAttr(id)}"`;
        if (nonce) open += ` nonce="${escapeHtmlAttr(nonce)}"`;
        open += '>';

        outHtml = outHtml.replace(full, `${open}\n${scriptCode}\n</script>`);
    }

    return outHtml;
}

function extractDbLocalObj(jsStr) {
    const varMatch = jsStr.match(/var\s+db_local\s*=\s*\{/m);
    if (!varMatch) return null;

    const braceStart = varMatch.index + varMatch[0].lastIndexOf('{');
    let braceCount = 1;
    let endIdx = braceStart + 1;
    while (endIdx < jsStr.length && braceCount > 0) {
        if (jsStr[endIdx] === '{') braceCount++;
        if (jsStr[endIdx] === '}') braceCount--;
        endIdx++;
    }

    return { start: braceStart, end: endIdx, objStr: jsStr.slice(braceStart, endIdx) };
}

async function processDbLocal(obj, baseHref) {
    if (typeof obj === 'string') {
        return looksLikeFile(obj) ? fileToDataUrl(obj, baseHref) : obj;
    }
    if (Array.isArray(obj)) {
        const output = [];
        for (const item of obj) output.push(await processDbLocal(item, baseHref));
        return output;
    }
    if (obj && typeof obj === 'object') {
        const output = {};
        for (const key of Object.keys(obj)) output[key] = await processDbLocal(obj[key], baseHref);
        return output;
    }
    return obj;
}

function renderJS(val, indent = 0) {
    const pad = '    '.repeat(indent);
    if (Array.isArray(val)) {
        if (val.length === 0) return '[]';
        return `[\n${val.map((x) => `${pad}    ${renderJS(x, indent + 1)}`).join(',\n')}\n${pad}]`;
    }
    if (val && typeof val === 'object') {
        const keys = Object.keys(val);
        if (keys.length === 0) return '{}';
        return `{\n${keys
            .map((k) => `${pad}    ${/^[a-zA-Z_][\w_]*$/.test(k) ? k : JSON.stringify(k)}: ${renderJS(val[k], indent + 1)}`)
            .join(',\n')}\n${pad}}`;
    }
    return JSON.stringify(val);
}

(async function run() {
    const options = parseArgs();
    let targetPaths = [options.output];

    if (options.config) {
        const buildConfig = loadBuildConfig(options.config);

        if (buildConfig.input) {
            options.input = buildConfig.input;
        }

        if (Object.keys(buildConfig.targets).length > 0) {
            if (options.target === 'all') {
                targetPaths = Object.values(buildConfig.targets);
            } else if (buildConfig.targets[options.target]) {
                targetPaths = [buildConfig.targets[options.target]];
            } else if (buildConfig.targets[DEFAULT_TARGET]) {
                targetPaths = [buildConfig.targets[DEFAULT_TARGET]];
            } else {
                console.error('[BUILD FATAL] Unknown target:', options.target);
                console.error('[BUILD] Available targets:', Object.keys(buildConfig.targets).join(', '));
                process.exit(1);
            }
        }

        if (options.output !== DEFAULT_OUTPUT) {
            targetPaths = [options.output];
        }
    }

    sourceHtmlPath = options.input;

    console.log('[BUILD] ==========================================');
    console.log('[BUILD] HTML Bundle Builder');
    console.log('[BUILD] ==========================================');
    console.log('[BUILD] Input :', sourceHtmlPath);
    console.log('[BUILD] Target:', options.target);
    if (options.config) {
        console.log('[BUILD] Config:', options.config);
    }
    console.log('[BUILD] Outputs:');
    targetPaths.forEach((targetPath) => console.log('[BUILD]  -', targetPath));
    console.log('');

    if (!fs.existsSync(sourceHtmlPath)) {
        console.error('[BUILD FATAL] Source HTML not found:', sourceHtmlPath);
        process.exit(1);
    }

    console.log('[BUILD] Reading source HTML...');
    let html = fs.readFileSync(sourceHtmlPath, 'utf8');

    const baseHref = extractBaseHref(html);
    if (baseHref) console.log('[BUILD] Found <base href>:', baseHref);

    console.log('[BUILD] Inlining CSS...');
    html = await inlineExternalCSS(html, baseHref);

    console.log('[BUILD] Inlining JS...');
    html = await inlineExternalScripts(html, baseHref);

    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    let foundScriptIdx = -1;
    let foundDbInfo = null;
    let scriptBody = '';

    for (let i = 0; i < scripts.length; i++) {
        scriptBody = scripts[i][1];
        foundDbInfo = extractDbLocalObj(scriptBody);
        if (foundDbInfo) {
            foundScriptIdx = i;
            break;
        }
    }

    if (foundScriptIdx !== -1) {
        console.log('[BUILD] Processing db_local object...');
        let dbLocal;
        try {
            dbLocal = eval(`(${foundDbInfo.objStr})`);
        } catch (e) {
            console.error('[BUILD ERROR] Failed to parse db_local:', e.message);
            process.exit(1);
        }

        const dbLocalDataUrl = await processDbLocal(dbLocal, baseHref);
        const newDbObjText = renderJS(dbLocalDataUrl, 0);
        const newBody = scriptBody.slice(0, foundDbInfo.start) + newDbObjText + scriptBody.slice(foundDbInfo.end);
        html = html.replace(scripts[foundScriptIdx][0], `<script>\n${newBody}\n</script>`);
    } else {
        console.log('[BUILD] db_local not found, skipping optional processing.');
    }

    console.log('[BUILD] Minifying HTML...');
    const minifiedHtml = minifyHtmlSafe(html);

    for (const outputPath of targetPaths) {
        const outputDir = path.dirname(outputPath);
        if (!fs.existsSync(outputDir)) {
            fs.mkdirSync(outputDir, { recursive: true });
        }
        fs.writeFileSync(outputPath, minifiedHtml, 'utf8');
        console.log('[BUILD] Created:', outputPath);
    }

    console.log('[BUILD] Done.');
})().catch((err) => {
    console.error('[BUILD FATAL]', err);
    process.exit(1);
});
