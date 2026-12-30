// stalkerengine.cjs – Motor centralizado para portais Stalker
const axios = require("axios");
const crypto = require("crypto");
const https = require('https');
const { PassThrough } = require('stream');
const { spawn } = require('child_process');

// Cache de autenticação (10 minutos)
const authCache = new Map();
const CACHE_TTL = 10 * 60 * 1000;

// ============================================================
// 1. AUTENTICAÇÃO (copiada do addon.cjs, com suporte a proxy)
// ============================================================
async function authenticate(config, proxyUrl = null) {
    const mac = (config.mac || "00:1A:79:00:00:00").toUpperCase();
    const macClean = mac.replace(/:/g, '').toUpperCase();
    const cleanBase = config.url.trim().replace(/\/$/, "");

    let baseHost, baseProto, basePort = '', basePath = '';
    try {
        const u = new URL(cleanBase);
        baseProto = u.protocol.replace(':', '');
        baseHost = u.hostname;
        basePort = u.port || '';
        basePath = u.pathname.replace(/\/$/, '').replace(/\/c$/i, '').replace(/\/stalker_portal$/i, '');
    } catch (e) {
        console.error('[AUTH] URL inválido:', cleanBase);
        return null;
    }

    const cacheKey = `auth_${cleanBase}_${mac}`;
    if (authCache.has(cacheKey)) {
        const cached = authCache.get(cacheKey);
        if (Date.now() - cached.timestamp < CACHE_TTL) return cached.data;
    }

    // ===== Identidade MAG =====
    const shortHash = crypto.createHash('md5').update(macClean).digest('hex').toUpperCase();
    const deviceIdHash = crypto.createHash('md5').update(mac).digest('hex').toUpperCase();
    const serialNumber = config.sn || ('8CA3' + shortHash.substring(4, 13));
    const deviceId1 = config.id1 || '';
    const deviceId2 = config.id2 || '';

    const userAgent = 'Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 2 rev: 250 Safari/533.3';
    const model = config.model || 'MAG250';

    // X-User-Agent completo — o my-i10 precisa disto
    const xUserAgentFull = `Model: ${model}; SW: 2.18-r14-pub-250; STB_active: true; Device ID: ${deviceId1 || deviceIdHash}; Device ID 2: ${deviceId2 || deviceIdHash}; Signature: 88e76854; SN: ${serialNumber}`;

    const cookieBase = `mac=${encodeURIComponent(mac)}; stb_lang=en; timezone=Europe%2FParis;`;

    const baseHeaders = {
        'Connection': 'close',
        'User-Agent': userAgent,
        'X-User-Agent': xUserAgentFull,
        'Cache-Control': 'no-cache',
        'X-Runtime-Info': 'render: gles; s_type: 250; s_ver: 0.2.18-r14;',
        'X-Requested-With': 'XMLHttpRequest',
        'Cookie': cookieBase
    };

    const metrics = JSON.stringify({
        mac: mac, sn: serialNumber, model: 'MAG250',
        type: 'stb', uid: '', random: ''
    });

    const VER = 'ImageDescription: 0.2.18-r23-250; ImageDate: Wed Aug 29 10:49:07 EEST 2018; PORTAL version: 5.6.2; API Version: JS API version: 343; STB API version: 146; Player Engine version: 0x58c';
    const HW_VER = '1.7-BD-00';
    const timestamp = String(Date.now());

    const endpointNames = ['portal.php', 'stalker2.php', 'server/load.php'];
    const pathsToTry = [];
    for (const ep of endpointNames) {
        if (basePath) pathsToTry.push(`${basePath}/${ep}`);
        pathsToTry.push(`/c/${ep}`);
        pathsToTry.push(`/${ep}`);
    }
    const uniquePaths = [...new Set(pathsToTry)];
    const baseUrl = `${baseProto}://${baseHost}${basePort ? ':' + basePort : ''}`;

    for (const path of uniquePaths) {
        const fullUrl = `${baseUrl}${path}?`;

        // ===== 1) HANDSHAKE com mac no query (restaurado) =====
        let token = null;
        let responseSn = null;
        for (let attempt = 1; attempt <= 3 && !token; attempt++) {
            const hsParams = new URLSearchParams({
                type: 'stb',
                action: 'handshake',
                mac: mac,                 // RESTAURADO
                token: '',
                JsHttpRequest: '1-xml'
            });
            try {
                const hsRes = await axios.get(
                    `${fullUrl}${hsParams}`,
                    getAxiosOpts(config, { headers: baseHeaders, timeout: 8000 }, proxyUrl)
                );
                let data = hsRes.data;
                if (typeof data === 'string') {
                    try { data = JSON.parse(data.replace(/\/\*[\s\S]*?\*\//g, "").trim()); } catch (e) {}
                }
                if (data?.js?.token) {
                    token = data.js.token;
                    responseSn = data.js.sn || null;   // RESTAURADO
                    break;
                }
            } catch (e) {
                if (attempt < 3) await new Promise(r => setTimeout(r, 1000));
            }
        }

        if (!token) {
            console.warn(`[AUTH ❌] Handshake falhou: ${path}`);
            continue;
        }
        console.log(`[AUTH ✅] Handshake OK: ${path}`);

        // ===== 2) Headers autenticados — Cookie COM token (restaurado) =====
        const authenticatedCookie = `${cookieBase} token=${token}; access_token=${token};`;
        const profileHeaders = {
            ...baseHeaders,
            'Authorization': `Bearer ${token}`,
            'Cookie': authenticatedCookie
        };

        // SN final: preferir o que o portal devolveu
        const finalSn = responseSn || serialNumber;

        // ===== 3) GET_PROFILE completo (22 params) =====
        const profileParams = {
            type: 'stb', action: 'get_profile', mac: mac, hd: '1',
            ver: VER, num_banks: '2', sn: finalSn, stb_type: 'MAG250',
            client_type: 'STB', image_version: '218', video_out: 'hdmi',
            device_id: deviceId1, device_id2: deviceId2, signature: '',
            auth_second_step: '0', hw_version: HW_VER, hw_version_2: HW_VER,
            not_valid_token: '0', metrics: metrics, timestamp: timestamp,
            api_signature: '261', JsHttpRequest: '1-xml'
        };

        let profileOk = false;
        try {
            const profRes = await axios.get(
                `${fullUrl}${new URLSearchParams(profileParams)}`,
                getAxiosOpts(config, { headers: profileHeaders, timeout: 8000 }, proxyUrl)
            );
            let pdata = profRes.data;
            if (typeof pdata === 'string') {
                try { pdata = JSON.parse(pdata.replace(/\/\*[\s\S]*?\*\//g, "").trim()); } catch (e) {}
            }
            const status = pdata?.js?.status;
            const hasProfile = pdata?.js && (pdata.js.id || pdata.js.name || pdata.js.mac);
            if (status !== 2 && status !== '2' && hasProfile) {
                profileOk = true;
                console.log(`[AUTH ✅] GetProfile OK: ${path}`);
            } else {
                console.warn(`[AUTH] GetProfile rejeitado (status=${status}): ${path}`);
            }
        } catch (e) {
            console.warn(`[AUTH] GetProfile erro: ${e.message}`);
        }

        // ===== 4) Fallback: get_profile simples (só token, como no antigo) =====
        if (!profileOk) {
            try {
                const simpleUrl = `${fullUrl}type=stb&action=get_profile&token=${token}&JsHttpRequest=1-xml`;
                await axios.get(simpleUrl, getAxiosOpts(config, { headers: profileHeaders, timeout: 8000 }, proxyUrl));
                profileOk = true;
                console.log(`[AUTH ✅] GetProfile (simples) OK: ${path}`);
            } catch (e) {
                console.warn(`[AUTH] GetProfile simples erro: ${e.message}`);
            }
        }

        // ===== 5) Fallback: alternate (método J) =====
        if (!profileOk) {
            const altParams = {
                type: 'stb', action: 'get_profile', hd: '1', num_banks: '2',
                sn: finalSn, client_type: 'STB', video_out: 'hdmi',
                auth_second_step: '0', not_valid_token: '0', JsHttpRequest: '1-xml'
            };
            try {
                const altRes = await axios.get(
                    `${fullUrl}${new URLSearchParams(altParams)}`,
                    getAxiosOpts(config, { headers: profileHeaders, timeout: 8000 }, proxyUrl)
                );
                let adata = altRes.data;
                if (typeof adata === 'string') {
                    try { adata = JSON.parse(adata.replace(/\/\*[\s\S]*?\*\//g, "").trim()); } catch (e) {}
                }
                const status = adata?.js?.status;
                if (status !== 2 && status !== '2') {
                    profileOk = true;
                    console.log(`[AUTH ✅] GetProfile alternate OK: ${path}`);
                }
            } catch (e) {
                console.warn(`[AUTH] GetProfile alt erro: ${e.message}`);
            }
        }

        if (profileOk) {
            // apiAlt path-aware: mantém /c/ se o api tiver /c/ (RESTAURADO)
            const apiAlt = fullUrl.replace(/\/[^\/]+\?$/, '/server/load.php?');
            const result = {
                api: fullUrl,
                apiAlt: apiAlt,
                token: token,
                authData: {
                    sn: finalSn,
                    signature: '',
                    deviceId: deviceId1,
                    deviceId2: deviceId2,
                    headers: profileHeaders
                }
            };
            authCache.set(cacheKey, { data: result, timestamp: Date.now() });
            return result;
        }
    }

    console.error(`[AUTH FATAL] Nenhum endpoint funcionou: ${mac}`);
    return null;
}

// ============================================================
// 2. CRIAÇÃO DE LINK (create_link unificado)
// ============================================================
async function createStreamLink(auth, config, stalkerCmd, type, sNum = null) {
    // ✅ Se cmd já é URL final, retornar directamente sem create_link
    if ((stalkerCmd.startsWith('http://') || stalkerCmd.startsWith('https://'))
    && !stalkerCmd.includes('localhost') && !stalkerCmd.includes('127.0.0.1')) {
    console.log(`[LINK] Cmd já é URL final — sem create_link`);
    return stalkerCmd;
}
    const cmdType = (type === "movie" || type === "series") ? "vod" : "itv";
    const seriesParam = sNum ? `&series=${sNum}` : '';
    const chCheck = type === "tv" ? "&force_ch_link_check=1" : "";
    const realCmd = stalkerCmd;

    const opts = getAxiosOpts(config, { headers: auth.authData.headers, timeout: 5000 }, config.proxy);

    // Lista de variantes, por ordem de tentativa
    const variants = [
        // 1. cmd sem long_lived (o que funciona no HuggingFace)
        { url: () => `${auth.api}type=${cmdType}&action=create_link&cmd=${encodeURIComponent(realCmd)}${seriesParam}&sn=${auth.authData.sn}&token=${auth.token}${chCheck}&JsHttpRequest=1-xml` },
        // 2. cmd com long_lived
        { url: () => `${auth.api}type=${cmdType}&action=create_link&cmd=${encodeURIComponent(realCmd)}${seriesParam}&sn=${auth.authData.sn}&token=${auth.token}${chCheck}&long_lived=1&JsHttpRequest=1-xml` },
        // 3. video_id sem long_lived
        { url: () => `${auth.api}type=${cmdType}&action=create_link&video_id=${encodeURIComponent(realCmd)}${seriesParam}&sn=${auth.authData.sn}&token=${auth.token}${chCheck}&JsHttpRequest=1-xml` },
        // 4. video_id com long_lived
        { url: () => `${auth.api}type=${cmdType}&action=create_link&video_id=${encodeURIComponent(realCmd)}${seriesParam}&sn=${auth.authData.sn}&token=${auth.token}${chCheck}&long_lived=1&JsHttpRequest=1-xml` }
    ];

    // Séries — variantes adicionais
    if (type === "series") {
        variants.push({ url: () => `${auth.api}type=series&action=create_link&video_id=${encodeURIComponent(realCmd)}${seriesParam}&sn=${auth.authData.sn}&token=${auth.token}${chCheck}&JsHttpRequest=1-xml` });
        variants.push({ url: () => `${auth.api}type=series&action=create_link&video_id=${encodeURIComponent(realCmd)}${seriesParam}&sn=${auth.authData.sn}&token=${auth.token}${chCheck}&long_lived=1&JsHttpRequest=1-xml` });
    }

    // Filmes e séries — movie_id
    if (type === "series" || type === "movie") {
        variants.push({ url: () => `${auth.api}type=vod&action=create_link&movie_id=${encodeURIComponent(realCmd)}${seriesParam}&sn=${auth.authData.sn}&token=${auth.token}${chCheck}&JsHttpRequest=1-xml` });
        variants.push({ url: () => `${auth.api}type=vod&action=create_link&movie_id=${encodeURIComponent(realCmd)}${seriesParam}&sn=${auth.authData.sn}&token=${auth.token}${chCheck}&long_lived=1&JsHttpRequest=1-xml` });
    }

    // Tentar cada variante até uma devolver URL válido
    for (const v of variants) {
        try {
            const res = await axios.get(v.url(), opts).catch(() => ({}));
            const url = extractUrl(res.data?.js);
            if (url) return url;
        } catch(e) { continue; }
    }

    return null;
}

function extractUrl(jsData) {
    if (!jsData) return null;
    let url = jsData?.cmd || jsData?.url || (typeof jsData === 'string' ? jsData : null);
    if (!url && typeof jsData === 'object') {
        url = Object.values(jsData).find(v => typeof v === 'string' && (v.startsWith('http') || v.includes('://')));
    }
    if (!url) return null;

    // 1. Remover prefixos ffmpeg/ffrt/rtmp e limpar whitespace
    url = url.trim().replace(/^['"`]?(ffrt|ffmpeg|ffrt2|rtmp)['"`]?\s+/i, "").trim();
    url = url.replace(/[\s\t\r\n]+/g, "");

    // 2. Tentar reparar duplicação de domínio APENAS se a URL for válida
    try {
        const u = new URL(url);
        const parts = u.pathname.split('/').filter(Boolean);
        const domainLikeRe = /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/i;

        for (let i = 1; i < parts.length - 1; i++) {
            if (domainLikeRe.test(parts[i]) && parts[i + 1] === parts[0]) {
                const last = parts[parts.length - 1];
                const fixedPath = '/' + [...parts.slice(0, i), last].join('/');
                const fixedUrl = `${u.protocol}//${u.host}${fixedPath}${u.search}`;
                console.log(`[URL FIX] ${fixedUrl}`);
                return fixedUrl;
            }
        }

        // URL válida mas sem duplicação → devolve como está
        return url;
    } catch(e) {
        // URL inválida (ex: tem TAB, mangled) → devolve raw para o portal decidir
        console.log(`[URL RAW] URL inválida, a devolver raw: ${url.substring(0, 80)}`);
        return url;
    }
}
/*
function extractUrl(jsData) {
    if (!jsData) return null;
    let url = jsData?.cmd || jsData?.url || (typeof jsData === 'string' ? jsData : null);
    if (!url && typeof jsData === 'object') {
        url = Object.values(jsData).find(v => typeof v === 'string' && (v.startsWith('http') || v.includes('://')));
    }
    return url ? url.trim().replace(/^(ffrt|ffmpeg|ffrt2|rtmp)\s+/i, "") : null;
}
*/
// ============================================================
// 3. RELAY FFMPEG (unificado, com proxy)
// ============================================================
function startFfmpegRelay(urlToPlay, headersObj, proxyUrl = null, legacyMode = false, onCloseCallback = null) {
    const headersStr = Object.entries(headersObj)
        .map(([k, v]) => `${k}: ${v}`)
        .join('\r\n') + '\r\n\r\n';

    const ffmpegArgs = [
    '-headers', headersStr,
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '5',
    '-fflags', 'nobuffer+discardcorrupt+genpts',
    '-err_detect', 'ignore_err',
    '-buffer_size', '1024k',
    '-max_delay', '500000',
    '-i', urlToPlay,
    '-c', 'copy',
    '-f', 'mpegts',
    '-loglevel', 'error',
    'pipe:1'
];

if (proxyUrl && proxyUrl.startsWith('http')) {
    ffmpegArgs.unshift('-http_proxy', proxyUrl);
    console.log(`[STALKER ENGINE] FFmpeg a usar proxy HTTP: ${proxyUrl}`);
}

if (legacyMode) {
    ffmpegArgs.splice(1, 0, '-re');
    console.log(`[STALKER ENGINE] Modo LEGACY ativado (-re).`);
}

const ffmpeg = spawn('ffmpeg', ffmpegArgs);
    const source = ffmpeg.stdout;
    ffmpeg.on('error', (err) => {
        console.error(`[STALKER ENGINE] Erro no FFmpeg: ${err.message}`);
        if (onCloseCallback) onCloseCallback(1);
    });
    ffmpeg.on('close', (code) => {
        console.log(`[STALKER ENGINE] FFmpeg encerrado (código ${code}).`);
        if (onCloseCallback) onCloseCallback(code);
    });
    source.kill = () => { if (!ffmpeg.killed) ffmpeg.kill('SIGKILL'); };
    return source;
}

// ============================================================
// 4. FILLER (ecrã preto)
// ============================================================
function generateFiller(durationSec = 4) {
    return new Promise((resolve, reject) => {
        const ffmpeg = spawn('ffmpeg', [
            '-f', 'lavfi',
            '-i', `color=c=black:s=320x240:d=${durationSec}`,
            '-f', 'mpegts',
            '-loglevel', 'error',
            'pipe:1'
        ]);
        resolve(ffmpeg.stdout);
        ffmpeg.on('error', reject);
    });
}

// ============================================================
// 5. GESTOR DE SESSÃO (broadcaster + clientes)
// ============================================================
class SessionManager {
    constructor() {
        this.activeStreams = {};
        this.pendingPromises = {};
        this.fillerAttempts = {};
        this.lastGoodUrl = {};
    }

    getSession(streamKey) {
        return this.activeStreams[streamKey] || null;
    }

    createSession(streamKey, res) {
        if (!this.activeStreams[streamKey]) {
            this.activeStreams[streamKey] = {
                broadcaster: new PassThrough({ highWaterMark: 1024 * 1024 * 5 }),
                clients: new Set(),
                source: null,
                timeout: null,
                renewTimer: null
            };
        }
        const cached = this.activeStreams[streamKey];
        cached.clients.add(res);
        return cached;
    }

    connectToExistingBroadcaster(cached, res, streamKey, req) {
        if (cached.broadcaster && !cached.broadcaster.destroyed) {
            console.log(`[PROXY TV] Reconexão rápida detetada.`);
            if (cached.timeout) { clearTimeout(cached.timeout); cached.timeout = null; }
            res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Connection': 'keep-alive', 'Access-Control-Allow-Origin': '*' });
            cached.broadcaster.pipe(res);
            cached.clients.add(res);
            req.on('close', () => {
                cached.clients.delete(res);
                cached.broadcaster.unpipe(res);
                if (cached.clients.size === 0) {
                    cached.timeout = setTimeout(() => {
                        if (cached.source && cached.source.kill) cached.source.kill();
                        if (cached.broadcaster) cached.broadcaster.destroy();
                        delete this.activeStreams[streamKey];
                        console.log(`[PROXY TV] Ligação libertada após inatividade.`);
                    }, 15000);
                }
            });
            return true;
        }
        return false;
    }
}

// ============================================================
// 6. FUNÇÕES AUXILIARES
// ============================================================
function getAxiosOpts(config, extraOpts = {}, proxyUrl = null) {
    let opts = { ...extraOpts };
    const httpsAgent = new https.Agent({ rejectUnauthorized: false });
    opts.httpsAgent = httpsAgent;
    
    const proxyStr = proxyUrl || (config && config.proxy ? config.proxy.trim() : null);
    
    if (proxyStr) {
        if (proxyStr.startsWith('socks')) {
            const { SocksProxyAgent } = require('socks-proxy-agent');
            const agent = new SocksProxyAgent(proxyStr);
            agent.options.rejectUnauthorized = false;
            opts.httpAgent = agent;
            opts.httpsAgent = agent;
        } else if (proxyStr.startsWith('http')) {
            try {
                const p = new URL(proxyStr);
                opts.proxy = {
                    protocol: p.protocol.replace(':', ''),
                    host: p.hostname,
                    port: parseInt(p.port),
                    auth: p.username ? { username: decodeURIComponent(p.username), password: decodeURIComponent(p.password) } : undefined
                };
            } catch(e) {}
        }
    }
    return opts;
}

// ============================================================
// 7. DETEÇÃO AUTOMÁTICA DE PIPELINE (sem listas fixas)
// ============================================================
async function tryMultiplePipelines(cleanUrl, auth, config, type, res, sessions, streamKey, req) {
    let methods;
    if (cleanUrl.includes('play_token')) {
    console.log(`[AUTO-DETECT] play_token detetado. Prioridade: ffmpeg-exact (1º repo) > ffmpeg-legacy > ...`);
    methods = [
        { name: 'ffmpeg-exact', fn: tryFfmpegExact },   // réplica exata do 1º repositório
        { name: 'ffmpeg-legacy', fn: tryFfmpegStreamLegacy },
        { name: 'ffmpeg-modern', fn: tryFfmpegModernRelay },
        { name: 'legacy', fn: tryLegacyRelay },
        { name: 'modern', fn: tryModernRelay },
        { name: 'redirect', fn: tryRedirect }
     ];
    } else {
        methods = [
            { name: 'direct', fn: tryDirectAccess },
            { name: 'modern', fn: tryModernRelay },
            { name: 'legacy', fn: tryLegacyRelay },
            { name: 'redirect', fn: tryRedirect }
        ];
    }

    for (const method of methods) {
        console.log(`[AUTO-DETECT] A tentar método: ${method.name}`);
        try {
            const result = await method.fn(cleanUrl, auth, config, type, res, sessions, streamKey, req);
            if (result && result.success) {
                console.log(`[AUTO-DETECT] Sucesso com método: ${method.name}`);
                return result;
            }
        } catch (e) {
            console.warn(`[AUTO-DETECT] Método ${method.name} falhou: ${e.message}`);
        }
    }
    return { success: false, error: 'Todos os métodos falharam' };
}

async function tryDirectAccess(urlToPlay, auth, config, type, res, sessions, streamKey, req) {
    if (!urlToPlay.includes('/ch/')) return { success: false };
    const basePortal = config.url.split('/c/')[0];
    const directUrl = basePortal + urlToPlay.substring(urlToPlay.indexOf('/ch/'));
    try {
        const response = await axios.get(directUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 2 rev: 250 Safari/533.3',
                'Referer': config.url + '/c/',
                'Connection': 'keep-alive'
            },
            responseType: 'stream',
            timeout: 3000,
            validateStatus: status => status === 200
        });
        return { success: true, source: response.data, method: 'direct' };
    } catch (e) {
        return { success: false };
    }
}

async function tryModernRelay(urlToPlay, auth, config, type, res, sessions, streamKey, req) {
    try {
        const streamHeaders = {
            ...auth.authData.headers,
            'Referer': config.url + '/c/',
            'Accept': '*/*',
            'Connection': 'keep-alive'
        };
        const axiosOpts = getAxiosOpts(config, {
            url: urlToPlay,
            headers: streamHeaders,
            responseType: 'stream',
            timeout: 5000
        });
        const streamRes = await axios(axiosOpts);
        return { success: true, source: streamRes.data, method: 'modern' };
    } catch (e) {
        return { success: false };
    }
}

async function tryLegacyRelay(urlToPlay, auth, config, type, res, sessions, streamKey, req) {
    try {
        const legacyHeaders = {
            'User-Agent': 'Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 2 rev: 250 Safari/533.3',
            'Cookie': auth.authData.headers['Cookie'] || '',
            'Referer': config.url + '/c/',
            'Connection': 'keep-alive'
        };
        const source = startFfmpegRelay(urlToPlay, legacyHeaders, config.proxy, true, null);
        return { success: true, source, method: 'legacy' };
    } catch (e) {
        return { success: false };
    }
}

async function tryRedirect(urlToPlay, auth, config, type, res, sessions, streamKey, req) {
    return { success: true, method: 'redirect', url: urlToPlay };
}

async function tryFfmpegModernRelay(urlToPlay, auth, config, type, res, sessions, streamKey, req) {
    try {
        const headersObj = {
            'User-Agent': 'Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 2 rev: 250 Safari/533.3',
            'Cookie': auth.authData.headers['Cookie'] || '',
            'Referer': config.url + '/c/',
            'Connection': 'keep-alive'
        };
        const source = startFfmpegRelay(urlToPlay, headersObj, config.proxy, false, null); // legacyMode = false
        return { success: true, source, method: 'ffmpeg-modern' };
    } catch (e) {
        return { success: false };
    }
}

async function tryFfmpegStreamLegacy(urlToPlay, auth, config, type, res, sessions, streamKey, req) {
    try {
        // Replica exatamente os headers que o 1º repositório enviava no doFfmpegStream
        const baseHeaders = auth.authData.headers || {};
        const ffmpegHeaders = {
            ...baseHeaders,                               // inclui Authorization, X-User-Agent, etc.
            'Cookie': baseHeaders['Cookie'] || '',       // garante que o cookie está presente
            'User-Agent': 'Mozilla/5.0 (Unknown; Linux armv7l) AppleWebKit/537.1+ (KHTML, like Gecko) Safari/537.1+ Stalker portal (0.5.66/0.5.66/1.0)',
            'Referer': config.url + '/c/',
            'Accept': '*/*',
            'Connection': 'keep-alive'
        };
        const source = startFfmpegRelay(urlToPlay, ffmpegHeaders, config.proxy, false, null);
        return { success: true, source, method: 'ffmpeg-legacy' };
    } catch (e) {
        return { success: false };
    }
}

async function tryFfmpegExact(urlToPlay, auth, config, type, res, sessions, streamKey, req) {
    try {
        // EXATAMENTE o mesmo código do doFfmpegStream do 1º repositório
        const rawHeaders = auth.authData.headers || {};
        const cookieString = rawHeaders['Cookie'] || '';
        const ffmpegHeaders = Object.entries({
            ...rawHeaders,
            'Cookie': cookieString,
            'User-Agent': 'Mozilla/5.0 (Unknown; Linux armv7l) AppleWebKit/537.1+ (KHTML, like Gecko) Safari/537.1+ Stalker portal (0.5.66/0.5.66/1.0)',
            'Referer': config.url.replace(/\/$/, "") + "/c/",
            'Accept': '*/*',
            'Connection': 'keep-alive'
        }).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n';

        const { spawn } = require('child_process');
        const ffmpegArgs = [
            '-headers', ffmpegHeaders,
            '-reconnect', '1',
            '-reconnect_streamed', '1',
            '-reconnect_delay_max', '5',
            '-fflags', 'nobuffer+discardcorrupt+genpts',
            '-err_detect', 'ignore_err',
            '-i', urlToPlay,
            '-c', 'copy',
            '-f', 'mpegts',
            '-loglevel', 'error',
            'pipe:1'
        ];

        // Se houver proxy HTTP, adiciona (mas o 1º repositório não usa proxy aqui; o user disse que funciona sem proxy)
        // No entanto, para manter a compatibilidade, podemos adicionar a opção se existir proxyUrl.
        const proxyUrl = config.proxy || null;
        if (proxyUrl && proxyUrl.startsWith('http')) {
            ffmpegArgs.unshift('-http_proxy', proxyUrl);
        }

        const ffmpeg = spawn('ffmpeg', ffmpegArgs);
        const source = ffmpeg.stdout;
        ffmpeg.on('error', (err) => {
            console.error(`[STALKER ENGINE] Erro no FFmpeg exato: ${err.message}`);
        });
        ffmpeg.on('close', (code) => {
            console.log(`[STALKER ENGINE] FFmpeg exato encerrado (código ${code}).`);
            // Não chamamos onCloseCallback para evitar loops desnecessários;
            // o tratamento de reconexão será feito pelo código que chamou este método.
        });
        source.kill = () => { if (!ffmpeg.killed) ffmpeg.kill('SIGKILL'); };
        return { success: true, source, method: 'ffmpeg-exact' };
    } catch (e) {
        return { success: false };
    }
}

// ============================================================
// EXPORTAÇÕES
// ============================================================
module.exports = {
    authenticate,
    createStreamLink,
    startFfmpegRelay,
    generateFiller,
    SessionManager,
    getAxiosOpts,
    authCache,
    CACHE_TTL,
    tryMultiplePipelines,
    tryFfmpegModernRelay,
    tryFfmpegStreamLegacy,
    tryFfmpegExact
};
