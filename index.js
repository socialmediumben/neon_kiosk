require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const nodemailer = require('nodemailer');
const cron = require('node-cron');
const fetch = (...args) => import('node-fetch').then(({default: f}) => f(...args));
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const {
    getLocalDateString,
    parseFlexibleDateToISO,
    formatISOToNeonDate,
    formatISOToMMDDYY,
    addDaysToISO,
    diffDaysISO,
    classifyCheckInActivity,
    isRetentionOutreachActivity,
    isAppGeneratedActivity,
    isGeneralStaffActivity,
    normalizeVerified,
    normalizeFunnelStage,
    normalizeLeadStatus,
    normalizeMinorStatus,
    getRecommendedCooldownDays,
    computeRetentionMetrics
} = require('./retentionLogic');
const {
    getReciprocalSecretLabel,
    parseBuddyBubbleJson,
    serializeBuddyBubbleJson,
    mergeBuddyIntoPayload,
    computeCustomBubbleSyncOps,
    upsertCustomBubbleInPayload,
    removeCustomBubbleFromPayload,
    parseSecretBubbleJson,
    serializeSecretBubbleJson,
    upsertSecretConnection,
    removeSecretConnection
} = require('./bubbleLogic');
const {
    normalizeInvoiceStatus,
    generatePublicToken,
    verifyPublicToken,
    computeCoverageEndDate,
    computeInvoiceTotals,
    formatCentsUsd,
    formatInvoiceNumber,
    buildInvoiceSubject,
    invoiceStatusToNeonStatusId,
    buildInvoiceNoteText,
    parseInvoiceFromActivity,
    toPublicInvoice
} = require('./invoiceLogic');

const app = express();
const port = process.env.PORT || 3000;
let activeCronJob = null;

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Neon CRM Auth & Endpoints
const getNeonAuth = () => {
    const orgId = process.env.NEON_ORG_ID;
    const apiKey = process.env.NEON_API_KEY;
    return Buffer.from(`${orgId}:${apiKey}`).toString('base64');
};
const getNeonApiUrl = () => process.env.NEON_API_URL || 'https://api.neoncrm.com/v2';

// Serve Kiosk Front-End
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});
app.use(express.static(__dirname));

// Neon One Constituent OAuth Token Exchange
const NEON_OAUTH_CLIENT_ID = process.env.NEON_OAUTH_CLIENT_ID || 'QBY_hNyRYp1-aVKwOmQ8ELY6tCd6vW2KJ00k57X3hWCY1wsiz87dFfD7lT7hVgqiyjsBkw8VUPJoOuBy0xVnfg==';
const NEON_OAUTH_CLIENT_SECRET = process.env.NEON_OAUTH_CLIENT_SECRET || 'ab489c86-81c7-3a9d-a2a8-82a5e95e3ae8';
const NEON_OAUTH_TOKEN_URL = 'https://socialmedium.app.neoncrm.com/nx/auth/oauth/token';

app.post('/api/oauth/token', async (req, res) => {
    try {
        const { code, redirect_uri } = req.body;
        if (!code) {
            return res.status(400).json({ error: 'Authorization code is required' });
        }

        const params = new URLSearchParams();
        params.append('grant_type', 'authorization_code');
        params.append('client_id', NEON_OAUTH_CLIENT_ID);
        params.append('client_secret', NEON_OAUTH_CLIENT_SECRET);
        params.append('code', code);
        params.append('redirect_uri', redirect_uri || 'https://app.socialmedium.space/auth/callback/');

        const tokenUrl = `${NEON_OAUTH_TOKEN_URL}?${params.toString()}`;
        console.log(`[OAuth] Exchanging code for token with redirect_uri: ${redirect_uri || 'https://app.socialmedium.space/auth/callback/'}`);

        const tokenResponse = await fetch(tokenUrl, {
            method: 'POST',
            headers: {
                'Accept': 'application/json'
            }
        });

        const text = await tokenResponse.text();
        console.log(`[OAuth] Neon response status: ${tokenResponse.status}, body: ${text}`);
        try {
            const data = JSON.parse(text);
            return res.status(tokenResponse.status).json(data);
        } catch (e) {
            return res.status(tokenResponse.status).send(text);
        }
    } catch (err) {
        console.error('OAuth token exchange error:', err);
        return res.status(500).json({ error: 'OAuth exchange failed', message: err.message });
    }
});

// ============================================================================
// Announcements API (Community Noticeboard for Social Medium App)
// ============================================================================
const ANNOUNCEMENT_FILE = path.join(__dirname, 'announcement.json');

const DEFAULT_ANNOUNCEMENT = {
    id: 'sm-announcement-default',
    title: 'Welcome to Social Medium!',
    message: 'Welcome to the official Social Medium Makerspace app! Check out upcoming events, view your tool certifications, and keep your profile up to date.',
    author: 'Ben Braunstein',
    updatedAt: new Date().toISOString(),
    active: true
};

const getStoredAnnouncement = () => {
    try {
        if (fs.existsSync(ANNOUNCEMENT_FILE)) {
            const raw = fs.readFileSync(ANNOUNCEMENT_FILE, 'utf8');
            return JSON.parse(raw);
        }
    } catch (e) {
        console.error('[Announcement] Error reading announcement.json:', e);
    }
    return DEFAULT_ANNOUNCEMENT;
};

const saveStoredAnnouncement = (data) => {
    try {
        fs.writeFileSync(ANNOUNCEMENT_FILE, JSON.stringify(data, null, 2), 'utf8');
        return true;
    } catch (e) {
        console.error('[Announcement] Error writing announcement.json:', e);
        return false;
    }
};

app.get('/api/announcement', (req, res) => {
    const announcement = getStoredAnnouncement();
    res.json({ success: true, announcement });
});

app.post('/api/announcement', (req, res) => {
    try {
        const { title, message, author, active } = req.body;
        if (!title || !message) {
            return res.status(400).json({ success: false, error: 'Title and message are required.' });
        }
        const current = getStoredAnnouncement();
        const updated = {
            id: current.id || 'sm-announcement-' + Date.now(),
            title: String(title).trim(),
            message: String(message).trim(),
            author: author ? String(author).trim() : (current.author || 'Makerspace Staff'),
            updatedAt: new Date().toISOString(),
            active: active !== undefined ? Boolean(active) : true
        };
        saveStoredAnnouncement(updated);
        console.log(`[Announcement] Updated by ${updated.author}: "${updated.title}"`);
        res.json({ success: true, announcement: updated });
    } catch (err) {
        console.error('[Announcement] Failed to save announcement:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================================
// Global App & Developer Settings API (Synchronized across all makerspace users)
// ============================================================================
const APP_SETTINGS_FILE = path.join(__dirname, 'app_settings.json');

const DEFAULT_APP_SETTINGS = {
    updatedAt: new Date().toISOString(),
    brandLogo: null,
    moduleVisibility: {
        costumeContest: 'none',
        gameRoom: 'all',
        store: 'all',
        impact: 'all'
    },
    impactSettings: {
        campaignId: '2',
        campaignName: 'Giving Tuesday 2026',
        goalAmount: 5000,
        raisedAmount: 0,
        pledgedAmount: 0,
        donorCount: 0,
        pledgeCount: 0,
        donationFormUrl: 'https://socialmedium.app.neoncrm.com/donation.jsp?campaign=2&',
        headline: 'Support Social Medium Makerspace',
        description: 'Help us expand tool access, support community workshops, and keep creativity thriving for all!',
        primaryColor: '#f16622',
        enabled: true,
        autoSyncNeon: true
    },
    portalDoorSettings: {
        contestMode: false,
        digitalBackground: true,
        sound: true,
        photoboothMode: false,
        impactMode: false,
        updatedAt: new Date().toISOString(),
        updatedBy: 'system'
    },
    xpRules: null,
    levelTiers: null,
    toolMappings: null,
    storeSettings: {
        donationFormUrl: 'https://socialmedium.app.neoncrm.com/forms/store-donation-form',
        balanceFieldId: '119',
        xpFieldId: '120',
        buddyAvatarFieldId: '',
        buddyBucksFieldId: ''
    },
    invoiceSettings: {
        checkoutMode: 'neonpay',
        fallbackFormUrl: process.env.NEON_INVOICE_FALLBACK_FORM_URL || 'https://socialmedium.app.neoncrm.com/forms/store-donation-form'
    },
    buddyAssets: [],
    buddyLayerOrder: null
};

const getStoredAppSettings = () => {
    try {
        if (fs.existsSync(APP_SETTINGS_FILE)) {
            const raw = fs.readFileSync(APP_SETTINGS_FILE, 'utf8');
            const parsed = JSON.parse(raw);
            return { ...DEFAULT_APP_SETTINGS, ...parsed };
        }
    } catch (e) {
        console.error('[App Settings] Error reading app_settings.json:', e);
    }
    return { ...DEFAULT_APP_SETTINGS };
};

const saveStoredAppSettings = (data) => {
    try {
        fs.writeFileSync(APP_SETTINGS_FILE, JSON.stringify(data, null, 2), 'utf8');
        return true;
    } catch (e) {
        console.error('[App Settings] Error writing app_settings.json:', e);
        return false;
    }
};

let lastCampaignStatsCache = { campaignId: null, timestamp: 0, stats: null };

async function syncLiveCampaignStats(impactSettings) {
    if (!impactSettings || !impactSettings.campaignId || impactSettings.autoSyncNeon === false) {
        return impactSettings;
    }
    const campaignId = String(impactSettings.campaignId).trim();
    const now = Date.now();
    // Cache for 20 seconds so we don't spam Neon API on rapid requests
    if (lastCampaignStatsCache.campaignId === campaignId && (now - lastCampaignStatsCache.timestamp < 20000) && lastCampaignStatsCache.stats) {
        return {
            ...impactSettings,
            ...lastCampaignStatsCache.stats
        };
    }
    try {
        const auth = getNeonAuth();
        const res = await fetch(`${getNeonApiUrl()}/campaigns/${campaignId}`, {
            headers: {
                'Authorization': `Basic ${auth}`,
                'NEON-API-VERSION': '2.11',
                'Content-Type': 'application/json'
            },
            signal: AbortSignal.timeout(6000)
        });
        if (res.ok) {
            const data = await res.json();
            const grandTotal = Number(data.statistics?.grandTotal ?? data.statistics?.donationAmount ?? 0);
            const donationCount = Number(data.statistics?.donationCount ?? 0);
            const pledgeAmount = Number(data.statistics?.pledgeAmount ?? 0);
            const pledgeCount = Number(data.statistics?.pledgeCount ?? 0);
            const goal = (typeof data.goal === 'number' && data.goal > 0) ? data.goal : (impactSettings.goalAmount || 5000);
            const stats = {
                raisedAmount: grandTotal,
                pledgedAmount: pledgeAmount,
                donorCount: donationCount,
                pledgeCount: pledgeCount,
                goalAmount: goal
            };
            lastCampaignStatsCache = { campaignId, timestamp: now, stats };
            console.log(`[Neon Kiosk] Synced live stats for campaign ${campaignId}: $${grandTotal} raised + $${pledgeAmount} pledged (${donationCount} donors, ${pledgeCount} pledges)`);
            return {
                ...impactSettings,
                ...stats
            };
        }
    } catch (err) {
        console.warn(`[Neon Kiosk] Error fetching live stats for campaign ${campaignId}:`, err.message);
    }
    return impactSettings;
}

// Helper to extract high-resolution photos from a public Google Photos shared album
async function parseGooglePhotosAlbum(albumUrl) {
    if (!albumUrl || !albumUrl.startsWith('http')) return [];
    try {
        const fetchFn = typeof fetch !== 'undefined' ? fetch : require('node-fetch');
        const res = await fetchFn(albumUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
            },
            redirect: 'follow'
        });
        const html = await res.text();
        const matches = html.match(/https:\/\/lh3\.googleusercontent\.com\/pw\/[a-zA-Z0-9_\-]+/g) || [];
        const seen = new Set();
        const photos = [];
        for (const m of matches) {
            if (!seen.has(m) && m.length > 40) {
                seen.add(m);
                photos.append ? photos.append(m + '=w1920-h1080') : photos.push(m + '=w1920-h1080');
            }
        }
        return photos;
    } catch (err) {
        console.warn('[Google Photos Parser] Failed to parse album:', err.message);
        return [];
    }
}

app.get('/api/parse-google-photos', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const albumUrl = req.query.url;
    if (!albumUrl) return res.status(400).json({ success: false, error: 'Missing ?url= parameter' });
    try {
        const photos = await parseGooglePhotosAlbum(albumUrl);
        res.json({ success: true, count: photos.length, photoUrls: photos });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/app-settings', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const settings = getStoredAppSettings();
    if (settings.impactSettings && settings.impactSettings.campaignId && settings.impactSettings.autoSyncNeon !== false) {
        settings.impactSettings = await syncLiveCampaignStats(settings.impactSettings);
    }
    res.json({ success: true, settings });
});

app.post('/api/app-settings', async (req, res) => {
    try {
        const current = getStoredAppSettings();
        const incoming = req.body || {};
        
        // Merge nested objects properly
        const updated = {
            ...current,
            ...incoming,
            moduleVisibility: {
                ...(current.moduleVisibility || {}),
                ...(incoming.moduleVisibility || {})
            },
            portalDoorSettings: {
                ...(current.portalDoorSettings || DEFAULT_APP_SETTINGS.portalDoorSettings),
                ...(incoming.portalDoorSettings || {})
            },
            storeSettings: {
                ...(current.storeSettings || {}),
                ...(incoming.storeSettings || {})
            },
            invoiceSettings: {
                ...(current.invoiceSettings || DEFAULT_APP_SETTINGS.invoiceSettings),
                ...(incoming.invoiceSettings || {})
            },
            impactSettings: {
                ...(current.impactSettings || DEFAULT_APP_SETTINGS.impactSettings),
                ...(incoming.impactSettings || {})
            },
            kioskDisplaySettings: {
                ...(current.kioskDisplaySettings || {}),
                ...(incoming.kioskDisplaySettings || {})
            },
            updatedAt: new Date().toISOString()
        };

        // If moduleVisibility.costumeContest was updated, sync with costume_contest.json
        if (incoming.moduleVisibility?.costumeContest) {
            try {
                const contest = getStoredCostumeContest();
                contest.visibility = incoming.moduleVisibility.costumeContest;
                contest.updatedAt = updated.updatedAt;
                saveStoredCostumeContest(contest);
            } catch (_) {}
        }

        // Auto-extract Google Photos if album URL was provided and photoUrls is empty or updated
        const incomingAlbumUrl = incoming.kioskDisplaySettings?.googlePhotosAlbumUrl;
        const currentAlbumUrl = current.kioskDisplaySettings?.googlePhotosAlbumUrl;
        if (incomingAlbumUrl && (incomingAlbumUrl !== currentAlbumUrl || !updated.kioskDisplaySettings.photoUrls || updated.kioskDisplaySettings.photoUrls.length === 0)) {
            try {
                const extractedPhotos = await parseGooglePhotosAlbum(incomingAlbumUrl);
                if (extractedPhotos && extractedPhotos.length > 0) {
                    updated.kioskDisplaySettings.photoUrls = extractedPhotos;
                    console.log(`[Google Photos Parser] Automatically extracted ${extractedPhotos.length} photos for kiosk display!`);
                }
            } catch (pErr) {
                console.warn('[Google Photos Parser] Auto-extraction notice:', pErr.message);
            }
        }

        saveStoredAppSettings(updated);
        console.log(`[App Settings] Saved global developer settings. Fields updated: ${Object.keys(incoming).join(', ')}`);
        res.json({ success: true, settings: updated });
    } catch (err) {
        console.error('[App Settings] Failed to save app settings:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================================
// Portal Door Remote Control Settings API
// ============================================================================
app.get('/api/portal-door/settings', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const settings = getStoredAppSettings();
    res.json({ success: true, settings: settings.portalDoorSettings || DEFAULT_APP_SETTINGS.portalDoorSettings });
});

app.post('/api/portal-door/settings', (req, res) => {
    try {
        const current = getStoredAppSettings();
        const incoming = req.body || {};
        const updatedPortalSettings = {
            ...(current.portalDoorSettings || DEFAULT_APP_SETTINGS.portalDoorSettings),
            ...incoming,
            updatedAt: new Date().toISOString()
        };
        current.portalDoorSettings = updatedPortalSettings;
        current.updatedAt = updatedPortalSettings.updatedAt;

        saveStoredAppSettings(current);
        console.log(`[Portal Door Settings] Updated by ${incoming.updatedBy || 'client'}:`, updatedPortalSettings);
        res.json({ success: true, settings: updatedPortalSettings });
    } catch (err) {
        console.error('[Portal Door Settings] Error updating settings:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================================
// Portal Photos API (Stores & retrieves photobooth captures by tap card)
// ============================================================================
const PORTAL_PHOTOS_FILE = path.join(__dirname, 'portal_photos.json');

const getStoredPortalPhotos = () => {
    try {
        if (fs.existsSync(PORTAL_PHOTOS_FILE)) {
            const raw = fs.readFileSync(PORTAL_PHOTOS_FILE, 'utf8');
            const data = JSON.parse(raw);
            return Array.isArray(data) ? data : [];
        }
    } catch (e) {
        console.error('[Portal Photos] Error reading portal_photos.json:', e);
    }
    return [];
};

const saveStoredPortalPhotos = (photos) => {
    try {
        fs.writeFileSync(PORTAL_PHOTOS_FILE, JSON.stringify(photos, null, 2), 'utf8');
        return true;
    } catch (e) {
        console.error('[Portal Photos] Error writing portal_photos.json:', e);
        return false;
    }
};

// Universal NFC / RFID Tap Card Normalization
function normalizeNfcTapCard(raw) {
    if (!raw) return '';
    const clean = String(raw).trim();
    if (/^\d{8,10}$/.test(clean)) return clean;
    const byteParts = clean.split(/[:\-\s]+/);
    if (byteParts.length >= 4 && byteParts.every(p => /^[0-9a-fA-F]{1,2}$/.test(p))) {
        const hex4Reverse = byteParts.slice(0, 4).reverse().map(p => p.padStart(2, '0')).join('');
        const dec = parseInt(hex4Reverse, 16);
        if (!isNaN(dec)) return dec.toString();
    }
    if (/^[0-9a-fA-F]{14}$/.test(clean)) {
        const b0 = clean.substring(0, 2), b1 = clean.substring(2, 4), b2 = clean.substring(4, 6), b3 = clean.substring(6, 8);
        const dec = parseInt(b3 + b2 + b1 + b0, 16);
        if (!isNaN(dec)) return dec.toString();
    }
    if (/^[0-9a-fA-F]{8}$/.test(clean)) {
        const dec = parseInt(clean, 16);
        if (!isNaN(dec)) return dec.toString();
    }
    return clean;
}

const GOOGLE_SHEET_PHOTOBOOTH_CSV_URL = 'https://docs.google.com/spreadsheets/d/1vwXuw-TBYxUXKXUSipa2drArRNXZuKNwbXFhxcVbIc0/gviz/tq?tqx=out:csv&sheet=Photobooth_Photos';

// Sync photos from Google Sheet Photobooth_Photos tab into memory/file cache
let lastSheetSync = 0;
async function syncPortalPhotosFromSheet(force = false) {
    const now = Date.now();
    if (!force && now - lastSheetSync < 60000) return; // cache for 1 minute
    lastSheetSync = now;

    try {
        const res = await fetch(`${GOOGLE_SHEET_PHOTOBOOTH_CSV_URL}&t=${now}`);
        if (!res.ok) return;
        const text = await res.text();
        if (!text || text.length < 20) return;

        const lines = text.split(/\r?\n/).filter(Boolean);
        if (lines.length < 2) return;

        const headerRow = lines[0].match(/(".*?"|[^",]+)(?=\s*,|\s*$)/g);
        let timeIdx = 0, cardIdx = 1, titleIdx = 2, urlIdx = 4, fileIdx = 5;
        if (headerRow && headerRow.length >= 5) {
            headerRow.forEach((h, idx) => {
                const norm = String(h || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                if (norm.includes('time') || norm.includes('date')) timeIdx = idx;
                else if (norm.includes('card') || norm === 'id') cardIdx = idx;
                else if (norm.includes('title') || norm.includes('name')) titleIdx = idx;
                else if (norm.includes('url') || norm.includes('image') || norm.includes('link')) urlIdx = idx;
                else if (norm.includes('file')) fileIdx = idx;
            });
        }

        const stored = getStoredPortalPhotos();
        const map = new Map();
        stored.forEach(p => { if (p && p.url) map.set(p.url, p); });

        for (let i = 1; i < lines.length; i++) {
            const row = lines[i].match(/(".*?"|[^",]+)(?=\s*,|\s*$)/g);
            if (!row || row.length < Math.min(urlIdx + 1, 5)) continue;
            const cleanFields = row.map(f => f.replace(/^"|"$/g, '').trim());

            const timestamp = cleanFields[timeIdx] || new Date().toISOString();
            const rawCardField = cleanFields[cardIdx] || '';
            let url = cleanFields[urlIdx] || '';
            let fileId = cleanFields[fileIdx] || '';

            // Automatically normalize Google Drive share links to high-speed direct image links
            const driveMatch = url.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?id=)([a-zA-Z0-9_-]+)/);
            if (driveMatch && driveMatch[1]) {
                if (!fileId) fileId = driveMatch[1];
                url = `https://lh3.googleusercontent.com/d/${driveMatch[1]}`;
            } else if (!url.startsWith('http') && fileId) {
                url = `https://lh3.googleusercontent.com/d/${fileId}`;
            }

            if (url && url.startsWith('http')) {
                // Split multiple card IDs by comma, semicolon, pipe, slash, or whitespace
                const tokens = rawCardField.split(/[,;|\/\s]+/).map(t => t.trim()).filter(Boolean);
                const normalizedTokens = tokens.map(t => normalizeNfcTapCard(t) || t);

                const existing = map.get(url);
                map.set(url, {
                    id: fileId || (existing?.id) || `photo_${Date.now()}_${i}`,
                    cardId: normalizedTokens.join(', ') || rawCardField,
                    rawCardId: rawCardField,
                    cardIds: normalizedTokens.length > 0 ? normalizedTokens : (rawCardField ? [rawCardField] : []),
                    url: url,
                    fileId: fileId || (existing?.fileId) || '',
                    downloadUrl: fileId ? `https://drive.google.com/uc?export=download&id=${fileId}` : url,
                    timestamp: timestamp
                });
            }
        }

        // Also sync from Google Apps Script Web App (reads complete sheet regardless of blank row gaps and includes Drive photos)
        try {
            const appsScriptRes = await fetch(`https://script.google.com/macros/s/AKfycbw8sI54Tsza9NwwLd-Id3DgGBg69L4N0VxwSp9d3_dryLdSB5CvmPGtPpzt2uymKRjwcQ/exec?t=${now}`);
            if (appsScriptRes.ok) {
                const asData = await appsScriptRes.json();
                if (asData && Array.isArray(asData.photos)) {
                    asData.photos.forEach(p => {
                        if (p && p.url) {
                            const rawCardField = p.cardId || '';
                            const tokens = rawCardField.split(/[,;|\/\s]+/).map(t => t.trim()).filter(Boolean);
                            const normalizedTokens = tokens.map(t => normalizeNfcTapCard(t) || t);
                            const existing = map.get(p.url);
                            map.set(p.url, {
                                id: p.fileId || existing?.id || p.id || `photo_${Date.now()}`,
                                cardId: normalizedTokens.join(', ') || rawCardField,
                                rawCardId: rawCardField,
                                cardIds: normalizedTokens.length > 0 ? normalizedTokens : (rawCardField ? [rawCardField] : []),
                                url: p.url,
                                fileId: p.fileId || existing?.fileId || '',
                                downloadUrl: p.downloadUrl || p.url,
                                timestamp: p.timestamp || existing?.timestamp || new Date().toISOString()
                            });
                        }
                    });
                }
            }
        } catch (_) {}

        const merged = Array.from(map.values());
        merged.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
        saveStoredPortalPhotos(merged);
        console.log(`[Portal Photos] Synced from Google Sheet: ${merged.length} photos total.`);
    } catch (err) {
        console.warn('[Portal Photos] Sheet sync error:', err.message);
    }
}

app.get('/api/portal-photos', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const { cardId, limit } = req.query;
        let photos = getStoredPortalPhotos();

        // If local cache is empty, automatically rehydrate from Google Sheet
        if (photos.length === 0) {
            await syncPortalPhotosFromSheet(true);
            photos = getStoredPortalPhotos();
        } else {
            // Background periodic sync
            syncPortalPhotosFromSheet(false).catch(() => {});
        }

        if (cardId) {
            const cleanCard = String(cardId).trim().toLowerCase();
            const normCard = normalizeNfcTapCard(cleanCard).toLowerCase();
            let hexCard = '';
            let decCard = '';
            if (/^\d+$/.test(cleanCard)) {
                try { hexCard = Number(cleanCard).toString(16).toLowerCase(); } catch (_) {}
                decCard = cleanCard;
            } else if (/^[0-9a-fA-F]+$/.test(cleanCard)) {
                hexCard = cleanCard;
                try {
                    const parsed = parseInt(cleanCard, 16);
                    if (!isNaN(parsed)) decCard = parsed.toString();
                } catch (_) {}
            }

            const candidateIds = new Set([cleanCard, normCard, hexCard, decCard].filter(Boolean));

            photos = photos.filter(p => {
                const rawCards = String(p.rawCardId || p.cardId || '').trim();
                if (!rawCards && (!p.cardIds || p.cardIds.length === 0)) return false;

                const tokens = new Set();
                rawCards.split(/[,;|\/\s]+/).map(t => t.trim()).filter(Boolean).forEach(t => tokens.add(t));
                if (Array.isArray(p.cardIds)) {
                    p.cardIds.forEach(c => {
                        if (c) String(c).split(/[,;|\/\s]+/).map(t => t.trim()).filter(Boolean).forEach(t => tokens.add(t));
                    });
                }

                for (const tok of tokens) {
                    const cleanTok = tok.toLowerCase();
                    if (candidateIds.has(cleanTok)) return true;

                    const normTok = normalizeNfcTapCard(cleanTok).toLowerCase();
                    if (candidateIds.has(normTok)) return true;

                    if (/^\d+$/.test(cleanTok)) {
                        try {
                            const hex = Number(cleanTok).toString(16).toLowerCase();
                            if (candidateIds.has(hex)) return true;
                        } catch (_) {}
                    } else if (/^[0-9a-fA-F]+$/.test(cleanTok)) {
                        try {
                            const dec = parseInt(cleanTok, 16).toString();
                            if (candidateIds.has(dec)) return true;
                        } catch (_) {}
                    }
                }
                return false;
            });
        }

        // Sort descending by timestamp (newest first)
        photos.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

        const max = parseInt(limit, 10) || 50;
        photos = photos.slice(0, max);

        res.json({ success: true, photos });
    } catch (err) {
        console.error('[Portal Photos] GET error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/portal-photos', (req, res) => {
    try {
        const { cardId, url, fileId, downloadUrl, timestamp } = req.body;
        if (!url) {
            return res.status(400).json({ success: false, error: 'Photo URL is required.' });
        }

        const photos = getStoredPortalPhotos();
        const rawCard = cardId ? String(cardId).trim() : '';
        const normalizedCard = normalizeNfcTapCard(rawCard);

        const photoRecord = {
            id: 'photo_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
            cardId: normalizedCard || rawCard,
            rawCardId: rawCard,
            url: String(url).trim(),
            fileId: fileId ? String(fileId).trim() : '',
            downloadUrl: downloadUrl ? String(downloadUrl).trim() : (fileId ? `https://drive.google.com/uc?export=download&id=${fileId}` : url),
            timestamp: timestamp || new Date().toISOString()
        };

        // Avoid exact duplicates
        const exists = photos.some(p => p.url === photoRecord.url && p.cardId === photoRecord.cardId);
        if (!exists) {
            photos.unshift(photoRecord);
            // Keep up to 500 recent photos
            if (photos.length > 500) {
                photos.splice(500);
            }
            saveStoredPortalPhotos(photos);
        }

        console.log(`[Portal Photos] Stored photo for card "${photoRecord.cardId}" (raw: "${rawCard}"): ${photoRecord.url}`);
        res.json({ success: true, photo: photoRecord });
    } catch (err) {
        console.error('[Portal Photos] POST error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================================
// Game Room Media API (Google Drive "Game Room Media" & Sheets "Game_Room_Media")
// ============================================================================
const GOOGLE_SHEET_GAMEROOM_CSV_URL = 'https://docs.google.com/spreadsheets/d/1vwXuw-TBYxUXKXUSipa2drArRNXZuKNwbXFhxcVbIc0/gviz/tq?tqx=out:csv&sheet=Game_Room_Media';
const GAMEROOM_MEDIA_FILE = path.join(__dirname, 'gameroom_media.json');

function getStoredGameRoomMedia() {
    try {
        if (fs.existsSync(GAMEROOM_MEDIA_FILE)) {
            const data = fs.readFileSync(GAMEROOM_MEDIA_FILE, 'utf-8');
            const parsed = JSON.parse(data);
            return Array.isArray(parsed) ? parsed : [];
        }
    } catch (err) {
        console.warn('[Game Room Media] Error reading gameroom_media.json:', err.message);
    }
    return [];
}

function saveStoredGameRoomMedia(items) {
    try {
        fs.writeFileSync(GAMEROOM_MEDIA_FILE, JSON.stringify(items, null, 2), 'utf-8');
    } catch (err) {
        console.warn('[Game Room Media] Error writing gameroom_media.json:', err.message);
    }
}

let lastGameRoomSheetSync = 0;
async function syncGameRoomMediaFromSheet(force = false) {
    const now = Date.now();
    if (!force && now - lastGameRoomSheetSync < 60000) return;
    lastGameRoomSheetSync = now;

    try {
        // 1. GViz CSV sync
        const res = await fetch(`${GOOGLE_SHEET_GAMEROOM_CSV_URL}&t=${now}`);
        if (res.ok) {
            const text = await res.text();
            if (text && text.length > 20) {
                const lines = text.split(/\r?\n/).filter(Boolean);
                if (lines.length >= 2) {
                    const headerRow = lines[0].match(/(".*?"|[^",]+)(?=\s*,|\s*$)/g);
                    let timeIdx = 0, cardIdx = 1, titleIdx = 2, typeIdx = 3, screenIdx = 4, urlIdx = 5, fileIdx = 6, uploaderIdx = 7, visIdx = 8;
                    if (headerRow && headerRow.length >= 6) {
                        headerRow.forEach((h, idx) => {
                            const norm = String(h || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                            if (norm.includes('time') || norm.includes('date')) timeIdx = idx;
                            else if (norm.includes('card') || norm === 'id') cardIdx = idx;
                            else if (norm.includes('uploader') || norm.includes('author') || norm.includes('member')) uploaderIdx = idx;
                            else if (norm.includes('title') || norm === 'name') titleIdx = idx;
                            else if (norm.includes('type')) typeIdx = idx;
                            else if (norm.includes('screen') || norm.includes('target')) screenIdx = idx;
                            else if (norm.includes('url') || norm.includes('link') || norm.includes('media') || norm.includes('image')) urlIdx = idx;
                            else if (norm.includes('file')) fileIdx = idx;
                            else if (norm.includes('visibility') || norm.includes('scope') || norm.includes('private')) visIdx = idx;
                        });
                    }

                    const stored = getStoredGameRoomMedia();
                    const map = new Map();
                    // Always retain locally stored items so newly uploaded media is never wiped out
                    stored.forEach(item => {
                        if (item && (item.fileId || item.url || item.id)) {
                            map.set(item.fileId || item.url || item.id, item);
                        }
                    });

                    for (let i = 1; i < lines.length; i++) {
                        const row = lines[i].match(/(".*?"|[^",]+)(?=\s*,|\s*$)/g);
                        if (!row || row.length < Math.min(urlIdx + 1, 6)) continue;
                        const cleanFields = row.map(f => f.replace(/^"|"$/g, '').trim());

                        const timestamp = cleanFields[timeIdx] || new Date().toISOString();
                        const rawCard = cleanFields[cardIdx] || '';
                        const title = cleanFields[titleIdx] || 'Custom Battlemap';
                        const type = cleanFields[typeIdx] || 'map';
                        const targetScreen = cleanFields[screenIdx] || 'table';
                        let url = cleanFields[urlIdx] || '';
                        let fileId = cleanFields[fileIdx] || '';
                        const uploaderName = cleanFields[uploaderIdx] || '';
                        let visibility = String(cleanFields[visIdx] || 'public').toLowerCase().trim();
                        if (visibility !== 'private') visibility = 'public';

                        const driveMatch = url.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?id=)([a-zA-Z0-9_-]+)/);
                        if (driveMatch && driveMatch[1]) {
                            if (!fileId) fileId = driveMatch[1];
                            url = `https://lh3.googleusercontent.com/d/${driveMatch[1]}`;
                        }

                        if (!url && !fileId) continue;
                        const itemKey = fileId || url;

                        map.set(itemKey, {
                            id: fileId || `gr_${i}`,
                            fileId,
                            cardId: rawCard,
                            title,
                            type,
                            targetScreen,
                            url: url || (fileId ? `https://lh3.googleusercontent.com/d/${fileId}` : ''),
                            downloadUrl: fileId ? `https://drive.google.com/uc?export=download&id=${fileId}` : url,
                            uploaderName,
                            visibility,
                            timestamp
                        });
                    }

                    const merged = Array.from(map.values()).sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
                    saveStoredGameRoomMedia(merged);
                }
            }
        }

        // 2. Apps Script Web App sync
        const appsScriptRes = await fetch(`https://script.google.com/macros/s/AKfycbw8sI54Tsza9NwwLd-Id3DgGBg69L4N0VxwSp9d3_dryLdSB5CvmPGtPpzt2uymKRjwcQ/exec?action=gameroom_media&all=true&t=${now}`);
        if (appsScriptRes.ok) {
            const asData = await appsScriptRes.json();
            if (asData && Array.isArray(asData.items) && asData.items.length > 0) {
                const stored = getStoredGameRoomMedia();
                const map = new Map();
                stored.forEach(i => { if (i && (i.fileId || i.url)) map.set(i.fileId || i.url, i); });
                asData.items.forEach(asItem => {
                    const key = asItem.fileId || asItem.url;
                    if (key) {
                        const existing = map.get(key) || {};
                        const safeTitle = (existing.title && existing.title !== asItem.uploaderName)
                            ? existing.title
                            : (asItem.title && asItem.title !== asItem.uploaderName ? asItem.title : (existing.title || asItem.title || 'Custom Battlemap'));
                        map.set(key, { ...existing, ...asItem, title: safeTitle });
                    }
                });
                const merged = Array.from(map.values()).sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
                saveStoredGameRoomMedia(merged);
            }
        }
    } catch (err) {
        console.warn('[Game Room Media] Sheet sync error:', err.message);
    }
}

app.get('/api/gameroom-media', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const { cardId, refresh, dev, scope } = req.query;
        if (refresh === 'true') {
            await syncGameRoomMediaFromSheet(true);
        } else {
            syncGameRoomMediaFromSheet(false).catch(() => {});
        }

        let items = getStoredGameRoomMedia();
        const cleanCard = cardId ? String(cardId).trim() : '';
        const normCard = cleanCard ? (normalizeNfcTapCard(cleanCard) || cleanCard) : '';
        const isDev = dev === 'true';

        // Filter based on visibility
        items = items.filter(item => {
            const isPrivate = item.visibility === 'private';
            const itemTokens = (item.cardId || '').split(/[,;\s]+/).map(t => normalizeNfcTapCard(t.trim()) || t.trim());
            const isOwner = Boolean(cleanCard && (itemTokens.includes(cleanCard) || itemTokens.includes(normCard) || item.cardId === cleanCard || item.cardId === normCard));

            if (scope === 'mine') {
                return isOwner;
            }

            if (isPrivate) {
                return isOwner || isDev;
            }
            return true;
        });

        res.json({ success: true, count: items.length, items });
    } catch (err) {
        console.error('[Game Room Media] GET error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/gameroom-media', async (req, res) => {
    try {
        const { cardId, uploaderName, title, type, targetScreen, visibility, file, image, data, fileName, mimeType } = req.body;
        const fileData = file || image || data;
        if (!fileData) {
            return res.status(400).json({ success: false, error: 'File data is required.' });
        }

        const effectiveVisibility = (visibility === 'private') ? 'private' : 'public';

        // Forward to Google Apps Script Web App
        const appsScriptRes = await fetch('https://script.google.com/macros/s/AKfycbw8sI54Tsza9NwwLd-Id3DgGBg69L4N0VxwSp9d3_dryLdSB5CvmPGtPpzt2uymKRjwcQ/exec', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                action: 'upload_gameroom_media',
                cardId: cardId ? String(cardId).trim() : '',
                uploaderName: uploaderName || '',
                title: title || '',
                type: type || 'map',
                targetScreen: targetScreen || 'table',
                visibility: effectiveVisibility,
                file: fileData,
                image: fileData,
                data: fileData,
                fileName: fileName || '',
                mimeType: mimeType || 'image/jpeg',
                timestamp: new Date().toISOString()
            })
        });

        const asResult = await appsScriptRes.json();
        if (asResult && (asResult.status === 'success' || asResult.success)) {
            const item = asResult.item || {
                id: asResult.fileId || `media_${Date.now()}`,
                fileId: asResult.fileId || '',
                cardId: cardId ? String(cardId).trim() : (asResult.cardId || ''),
                uploaderName: uploaderName || '',
                title: title || (fileName ? fileName.replace(/\.[^/.]+$/, '').replace(/[-_]/g, ' ') : 'Custom Battlemap'),
                type: type || 'map',
                targetScreen: targetScreen || 'table',
                visibility: effectiveVisibility,
                url: asResult.url || '',
                downloadUrl: asResult.downloadUrl || asResult.url || '',
                timestamp: new Date().toISOString()
            };
            const items = getStoredGameRoomMedia();
            items.unshift(item);
            saveStoredGameRoomMedia(items);
            console.log(`[Game Room Media] Uploaded and logged: "${item.title}" (${item.url})`);
            return res.json({ success: true, item });
        } else {
            return res.status(500).json({ success: false, error: asResult.message || 'Google Drive upload failed.' });
        }
    } catch (err) {
        console.error('[Game Room Media] POST error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/gameroom-media/:id', async (req, res) => {
    try {
        const { id } = req.params;
        if (!id) {
            return res.status(400).json({ success: false, error: 'Media ID is required.' });
        }

        // Forward to Google Apps Script Web App
        let asResult = null;
        try {
            const appsScriptRes = await fetch('https://script.google.com/macros/s/AKfycbw8sI54Tsza9NwwLd-Id3DgGBg69L4N0VxwSp9d3_dryLdSB5CvmPGtPpzt2uymKRjwcQ/exec', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'delete_gameroom_media',
                    source: 'Game_Room_Media',
                    id
                })
            });
            asResult = await appsScriptRes.json();
        } catch (asErr) {
            console.warn('[Game Room Media] Apps script delete warning:', asErr.message);
        }

        const items = getStoredGameRoomMedia().filter(i => i.id !== id && i.fileId !== id);
        saveStoredGameRoomMedia(items);

        res.json({ success: true, result: asResult });
    } catch (err) {
        console.error('[Game Room Media] DELETE error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ==========================================
// GAME ROOM CUSTOM PRESETS
// ==========================================
const GAMEROOM_PRESETS_FILE = path.join(__dirname, 'gameroom_presets.json');

function getStoredGameRoomPresets() {
    try {
        if (fs.existsSync(GAMEROOM_PRESETS_FILE)) {
            const data = fs.readFileSync(GAMEROOM_PRESETS_FILE, 'utf-8');
            const parsed = JSON.parse(data);
            return Array.isArray(parsed) ? parsed : [];
        }
    } catch (err) {
        console.warn('[Game Room Presets] Error reading gameroom_presets.json:', err.message);
    }
    return [];
}

function saveStoredGameRoomPresets(presets) {
    try {
        fs.writeFileSync(GAMEROOM_PRESETS_FILE, JSON.stringify(presets, null, 2), 'utf-8');
        return true;
    } catch (err) {
        console.warn('[Game Room Presets] Error writing gameroom_presets.json:', err.message);
        return false;
    }
}

let lastPresetsSyncTime = 0;
async function syncGameRoomPresetsFromSheet(force = false) {
    const now = Date.now();
    if (!force && (now - lastPresetsSyncTime < 30000)) return;
    lastPresetsSyncTime = now;

    try {
        const appsScriptRes = await fetch(`https://script.google.com/macros/s/AKfycbw8sI54Tsza9NwwLd-Id3DgGBg69L4N0VxwSp9d3_dryLdSB5CvmPGtPpzt2uymKRjwcQ/exec?action=gameroom_presets&all=true&t=${now}`);
        if (appsScriptRes.ok) {
            const asData = await appsScriptRes.json();
            if (asData && Array.isArray(asData.presets)) {
                const stored = getStoredGameRoomPresets();
                const map = new Map();
                stored.forEach(p => { if (p && p.id) map.set(p.id, p); });
                asData.presets.forEach(p => {
                    if (p && p.id) {
                        const existing = map.get(p.id) || {};
                        const cleaned = {};
                        Object.keys(p).forEach(k => {
                            if (p[k] !== undefined && p[k] !== '') cleaned[k] = p[k];
                        });
                        map.set(p.id, { ...existing, ...cleaned });
                    }
                });
                const merged = Array.from(map.values()).sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
                saveStoredGameRoomPresets(merged);
            }
        }
    } catch (err) {
        console.warn('[Game Room Presets] Sheet sync error:', err.message);
    }
}

app.get('/api/gameroom-presets', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const { cardId, dev, scope, refresh } = req.query;

        if (refresh === 'true' || getStoredGameRoomPresets().length === 0) {
            await syncGameRoomPresetsFromSheet(true);
        } else {
            syncGameRoomPresetsFromSheet(false).catch(() => {});
        }

        let presets = getStoredGameRoomPresets();

        const cleanCard = cardId ? String(cardId).trim() : '';
        const normCard = cleanCard ? (normalizeNfcTapCard(cleanCard) || cleanCard) : '';
        const isDev = dev === 'true';

        presets = presets.filter(preset => {
            const isPrivate = preset.visibility === 'private';
            const itemTokens = (preset.cardId || '').split(/[,;\s]+/).map(t => normalizeNfcTapCard(t.trim()) || t.trim());
            const isOwner = Boolean(cleanCard && (itemTokens.includes(cleanCard) || itemTokens.includes(normCard) || preset.cardId === cleanCard || preset.cardId === normCard));

            if (scope === 'mine') {
                return isOwner;
            }
            if (isPrivate) {
                return isOwner || isDev;
            }
            return true;
        });

        res.json({ success: true, count: presets.length, presets });
    } catch (err) {
        console.error('[Game Room Presets] GET error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/gameroom-presets', (req, res) => {
    try {
        const {
            id, name, description, lightingName, lightingHex, brightness,
            windowMedia, windowMediaUrl, frameMedia, frameMediaUrl, tableMedia, tableMediaUrl,
            showWindowMullions, tableGridEnabled, tableGridShape, tableGridColor, tableWhiteBorder,
            tag, cardId, uploaderName, visibility
        } = req.body || {};

        if (!name || !name.trim()) {
            return res.status(400).json({ success: false, error: 'Preset name is required.' });
        }

        const presetId = (id && String(id).trim()) || `preset_${Date.now()}`;
        const newPreset = {
            id: presetId,
            name: name.trim(),
            description: description ? description.trim() : '',
            lightingName: lightingName ? lightingName.trim() : 'Custom Chamber Lighting',
            lightingHex: lightingHex || '#f59e0b',
            brightness: Number(brightness) || 80,
            windowMedia: windowMedia || 'Custom Window Atmosphere',
            windowMediaUrl: windowMediaUrl || '',
            frameMedia: frameMedia || 'Custom Picture Frame',
            frameMediaUrl: frameMediaUrl || '',
            tableMedia: tableMedia || 'Custom Tabletop Battlemap',
            tableMediaUrl: tableMediaUrl || '',
            showWindowMullions: showWindowMullions !== undefined ? Boolean(showWindowMullions) : true,
            tableGridEnabled: tableGridEnabled !== undefined ? Boolean(tableGridEnabled) : true,
            tableGridShape: tableGridShape === 'hex' ? 'hex' : 'square',
            tableGridColor: typeof tableGridColor === 'string' && tableGridColor.trim() ? tableGridColor.trim() : 'rgba(255, 215, 0, 0.35)',
            tableWhiteBorder: typeof tableWhiteBorder === 'boolean' ? tableWhiteBorder : null,
            tag: tag ? tag.trim() : 'Custom',
            cardId: cardId ? String(cardId).trim() : '',
            uploaderName: uploaderName ? uploaderName.trim() : 'Member',
            visibility: (visibility === 'private') ? 'private' : 'public',
            isCustom: true,
            createdAt: new Date().toISOString()
        };

        const presets = getStoredGameRoomPresets();
        const existingIdx = presets.findIndex(p => p.id === presetId);
        if (existingIdx >= 0) {
            presets[existingIdx] = newPreset;
        } else {
            presets.unshift(newPreset);
        }

        saveStoredGameRoomPresets(presets);
        console.log(`[Game Room Presets] Saved preset "${newPreset.name}" (${newPreset.visibility}) by ${newPreset.uploaderName}`);

        // Asynchronously forward to Google Apps Script for permanent Google Sheet persistence
        fetch('https://script.google.com/macros/s/AKfycbw8sI54Tsza9NwwLd-Id3DgGBg69L4N0VxwSp9d3_dryLdSB5CvmPGtPpzt2uymKRjwcQ/exec', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                action: 'save_gameroom_preset',
                ...newPreset
            })
        }).catch(e => console.warn('[Game Room Presets] Apps Script save sync error:', e.message));

        res.json({ success: true, preset: newPreset });
    } catch (err) {
        console.error('[Game Room Presets] POST error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/gameroom-presets/:id', (req, res) => {
    try {
        const { id } = req.params;
        if (!id) {
            return res.status(400).json({ success: false, error: 'Preset ID is required.' });
        }

        const presets = getStoredGameRoomPresets().filter(p => p.id !== id);
        saveStoredGameRoomPresets(presets);
        console.log(`[Game Room Presets] Deleted preset "${id}"`);

        // Asynchronously forward deletion to Google Apps Script
        fetch('https://script.google.com/macros/s/AKfycbw8sI54Tsza9NwwLd-Id3DgGBg69L4N0VxwSp9d3_dryLdSB5CvmPGtPpzt2uymKRjwcQ/exec', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                action: 'delete_gameroom_preset',
                id
            })
        }).catch(e => console.warn('[Game Room Presets] Apps Script delete sync error:', e.message));

        res.json({ success: true, id });
    } catch (err) {
        console.error('[Game Room Presets] DELETE error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================================
// Costume Contest API (Portal Door Photobooth & Social Medium App Module)
// ============================================================================
const COSTUME_CONTEST_FILE = path.join(__dirname, 'costume_contest.json');

const DEFAULT_COSTUME_CONTEST = {
    status: 'submissions', // 'submissions' | 'voting' | 'ended'
    visibility: 'none', // 'all' (all users) | 'staff' (staff only) | 'none' (hidden from everyone except developer)
    updatedAt: new Date().toISOString(),
    entries: [],
    votes: {} // voterId -> entryId
};

const getStoredCostumeContest = () => {
    try {
        if (fs.existsSync(COSTUME_CONTEST_FILE)) {
            const raw = fs.readFileSync(COSTUME_CONTEST_FILE, 'utf8');
            const data = JSON.parse(raw);
            if (data && typeof data === 'object') {
                if (!Array.isArray(data.entries)) data.entries = [];
                if (!data.votes || typeof data.votes !== 'object') data.votes = {};
                if (!data.status) data.status = 'submissions';
                if (!data.visibility || !['all', 'staff', 'none'].includes(data.visibility)) {
                    data.visibility = 'all';
                }
                return data;
            }
        }
    } catch (e) {
        console.error('[Costume Contest] Error reading costume_contest.json:', e);
    }
    return JSON.parse(JSON.stringify(DEFAULT_COSTUME_CONTEST));
};

const saveStoredCostumeContest = (data) => {
    try {
        fs.writeFileSync(COSTUME_CONTEST_FILE, JSON.stringify(data, null, 2), 'utf8');
        return true;
    } catch (e) {
        console.error('[Costume Contest] Error writing costume_contest.json:', e);
        return false;
    }
};

app.get('/api/costume-contest', (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const contest = getStoredCostumeContest();
        const isDev = req.query.dev === 'true' || req.query.isDev === 'true';
        const voterId = req.query.voterId ? String(req.query.voterId).trim() : null;

        // Calculate vote counts per entry
        const voteCounts = {};
        Object.values(contest.votes).forEach(entryId => {
            voteCounts[entryId] = (voteCounts[entryId] || 0) + 1;
        });

        const totalVotes = Object.keys(contest.votes).length;

        // Prepare entries with or without vote counts depending on role / phase
        const entriesWithVotes = contest.entries.map(entry => {
            const count = voteCounts[entry.id] || 0;
            const pct = totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0;
            if (isDev || contest.status === 'ended') {
                return { ...entry, votesCount: count, votePercentage: pct };
            }
            return { ...entry }; // Hide vote counts during active voting to prevent bias
        });

        // Generate leaderboard for developers or when ended
        let leaderboard = null;
        if (isDev || contest.status === 'ended') {
            leaderboard = [...entriesWithVotes].sort((a, b) => (b.votesCount || 0) - (a.votesCount || 0));
        }

        const userVotedEntryId = voterId && contest.votes[voterId] ? contest.votes[voterId] : null;

        res.json({
            success: true,
            status: contest.status,
            visibility: contest.visibility || 'all',
            updatedAt: contest.updatedAt,
            entries: entriesWithVotes,
            totalVotes,
            userVotedEntryId,
            leaderboard
        });
    } catch (err) {
        console.error('[Costume Contest] GET error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/costume-contest/entry', (req, res) => {
    try {
        const { photoUrl, cardIds, participantNames, fileId, costumeTitle, timestamp } = req.body;
        if (!photoUrl) {
            return res.status(400).json({ success: false, error: 'photoUrl is required.' });
        }

        const contest = getStoredCostumeContest();

        const newEntry = {
            id: 'contest_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
            photoUrl: String(photoUrl).trim(),
            fileId: fileId ? String(fileId).trim() : '',
            cardIds: Array.isArray(cardIds) ? cardIds : (cardIds ? [String(cardIds)] : []),
            participantNames: Array.isArray(participantNames) ? participantNames : (participantNames ? [String(participantNames)] : []),
            costumeTitle: costumeTitle ? String(costumeTitle).trim() : '',
            timestamp: timestamp || new Date().toISOString()
        };

        // Prepend so newest entries appear first
        contest.entries.unshift(newEntry);
        contest.updatedAt = new Date().toISOString();

        saveStoredCostumeContest(contest);
        console.log(`[Costume Contest] New entry submitted: ${newEntry.id} (${newEntry.participantNames.join(', ') || 'Contestant'})`);
        res.json({ success: true, entry: newEntry });
    } catch (err) {
        console.error('[Costume Contest] Entry POST error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/costume-contest/status', (req, res) => {
    try {
        const { status } = req.body;
        if (!['submissions', 'voting', 'ended'].includes(status)) {
            return res.status(400).json({ success: false, error: 'Invalid status. Must be submissions, voting, or ended.' });
        }

        const contest = getStoredCostumeContest();
        contest.status = status;
        contest.updatedAt = new Date().toISOString();
        saveStoredCostumeContest(contest);

        console.log(`[Costume Contest] Status changed to: ${status}`);
        res.json({ success: true, status: contest.status });
    } catch (err) {
        console.error('[Costume Contest] Status POST error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/costume-contest/visibility', (req, res) => {
    try {
        const { visibility } = req.body;
        if (!['all', 'staff', 'none'].includes(visibility)) {
            return res.status(400).json({ success: false, error: 'Invalid visibility. Must be "all", "staff", or "none".' });
        }

        const contest = getStoredCostumeContest();
        contest.visibility = visibility;
        contest.updatedAt = new Date().toISOString();
        saveStoredCostumeContest(contest);

        try {
            const settings = getStoredAppSettings();
            settings.moduleVisibility = {
                ...(settings.moduleVisibility || {}),
                costumeContest: visibility
            };
            settings.updatedAt = contest.updatedAt;
            saveStoredAppSettings(settings);
        } catch (_) {}

        console.log(`[Costume Contest] Visibility changed to: ${visibility}`);
        res.json({ success: true, visibility: contest.visibility });
    } catch (err) {
        console.error('[Costume Contest] Visibility POST error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/costume-contest/vote', (req, res) => {
    try {
        const { voterId, entryId } = req.body;
        if (!voterId || !entryId) {
            return res.status(400).json({ success: false, error: 'voterId and entryId are required.' });
        }

        const contest = getStoredCostumeContest();
        if (contest.status !== 'voting') {
            return res.status(400).json({ success: false, error: 'Voting is not currently active.' });
        }

        const cleanVoter = String(voterId).trim();
        const cleanEntry = String(entryId).trim();

        // Check entry exists
        const exists = contest.entries.some(e => e.id === cleanEntry);
        if (!exists) {
            return res.status(404).json({ success: false, error: 'Contest entry not found.' });
        }

        // Record vote (replaces previous vote if user changes their mind)
        contest.votes[cleanVoter] = cleanEntry;
        contest.updatedAt = new Date().toISOString();
        saveStoredCostumeContest(contest);

        const totalVotes = Object.keys(contest.votes).length;
        console.log(`[Costume Contest] Vote recorded: ${cleanVoter} -> ${cleanEntry} (Total: ${totalVotes})`);
        res.json({ success: true, votedEntryId: cleanEntry, totalVotes });
    } catch (err) {
        console.error('[Costume Contest] Vote POST error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/costume-contest/delete', (req, res) => {
    try {
        const { entryId } = req.body;
        if (!entryId) {
            return res.status(400).json({ success: false, error: 'entryId is required.' });
        }

        const cleanEntry = String(entryId).trim();
        const contest = getStoredCostumeContest();

        const prevCount = contest.entries.length;
        contest.entries = contest.entries.filter(e => e.id !== cleanEntry);

        if (contest.entries.length === prevCount) {
            return res.status(404).json({ success: false, error: 'Entry not found.' });
        }

        // Clean up any votes that pointed to this entry
        let cleanedVotesCount = 0;
        Object.keys(contest.votes).forEach(vId => {
            if (contest.votes[vId] === cleanEntry) {
                delete contest.votes[vId];
                cleanedVotesCount++;
            }
        });

        contest.updatedAt = new Date().toISOString();
        saveStoredCostumeContest(contest);

        console.log(`[Costume Contest] Deleted entry: ${cleanEntry} (and cleaned up ${cleanedVotesCount} vote(s))`);
        res.json({ success: true, deletedEntryId: cleanEntry, cleanedVotesCount });
    } catch (err) {
        console.error('[Costume Contest] Delete POST error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/costume-contest/reset', (req, res) => {
    try {
        const contest = {
            status: 'submissions',
            updatedAt: new Date().toISOString(),
            entries: [],
            votes: {}
        };
        saveStoredCostumeContest(contest);
        console.log('[Costume Contest] Reset contest data to blank state.');
        res.json({ success: true });
    } catch (err) {
        console.error('[Costume Contest] Reset POST error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================================
// Neon CRM Activities Intelligence Dashboard Backend Routes
// ============================================================================

// Mock Data Generator
const generateMockActivities = () => {
    const subjects = [
        'Membership Renewal Welcome Call',
        'Follow up on Annual Gala Ticket Purchase',
        'Major Donor Coffee Meeting',
        'Volunteer Orientation Follow-up',
        'Corporate Sponsorship Outreach',
        'Inquiry about Monthly Giving Circle',
        'Stewardship Call - 5 Year Donor Anniversary',
        'Legacy Gift Inquiry Response',
        'Website Feedback Intake Call',
        'Newsletter Unsubscribe Retention Call',
        'Thank You Call - First Time Donation',
        'Board Meeting Agenda Review',
        'Fall Festival Volunteer Recruitment',
        'End of Year Campaign Prep Meeting'
    ];

    const types = ['Phone Call', 'Email', 'Meeting', 'Task', 'Letter', 'Event'];
    const statuses = ['Pending', 'Completed', 'In Progress', 'Deferred', 'Cancelled'];
    const priorities = ['High', 'Normal', 'Low'];
    const members = [
        { id: '10982', name: 'Alice Henderson' },
        { id: '10432', name: 'Robert Chen' },
        { id: '10283', name: 'Samantha Carter' },
        { id: '10741', name: 'James Peterson' },
        { id: '10512', name: 'Marcus Aurelius' },
        { id: '10884', name: 'Elena Rostova' },
        { id: '11023', name: 'David Beckham' }
    ];
    const staff = ['Sarah Jenkins', 'Michael Chang', 'Emily Rodriguez', 'David Kim'];
    const notes = [
        'Spoke on phone, very excited to renew membership next month.',
        'Sent follow up email with Gala details and parking directions.',
        'Discussed corporate giving pathways and sponsor benefits.',
        'Completed orientation registration, scheduled first shift.',
        'Voicemail left. Will call back in 3 business days.',
        'Constituent expressed interest in legacy giving, requested brochure.',
        'Verified updated address and email details during conversation.',
        'Meeting rescheduled to next Friday at 10:00 AM.'
    ];

    const mockList = [];
    const now = new Date();

    for (let i = 0; i < 45; i++) {
        const activityDate = new Date();
        const offsetDays = Math.floor(Math.random() * 37) - 30; // -30 to +7 days
        activityDate.setDate(now.getDate() + offsetDays);

        const isPast = activityDate < now;
        let status = 'Pending';
        if (isPast) {
            status = Math.random() > 0.3 ? 'Completed' : (Math.random() > 0.5 ? 'Deferred' : 'Pending');
        } else {
            status = Math.random() > 0.8 ? 'Completed' : 'Pending';
        }

        const member = members[Math.floor(Math.random() * members.length)];
        const priority = priorities[Math.floor(Math.random() * priorities.length)];

        mockList.push({
            'Activity ID': (20450 + i).toString(),
            'Activity Subject': subjects[Math.floor(Math.random() * subjects.length)],
            'Activity Date': activityDate.toISOString().split('T')[0],
            'Status': status,
            'Priority': priority,
            'Activity Type': types[Math.floor(Math.random() * types.length)],
            'Client ID': member.id,
            'Client Name': member.name,
            'Created By': staff[Math.floor(Math.random() * staff.length)],
            'Activity Note': notes[Math.floor(Math.random() * notes.length)]
        });
    }

    return mockList.sort((a, b) => new Date(b['Activity Date']) - new Date(a['Activity Date']));
};

// Update .env file helper
const updateEnvFile = (config) => {
    try {
        const envPath = path.join(__dirname, '.env');
        let envContent = '';
        if (fs.existsSync(envPath)) {
            envContent = fs.readFileSync(envPath, 'utf8');
        }

        const lines = envContent.split('\n');
        const updatedKeys = new Set();

        const newLines = lines.map(line => {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) return line;
            const parts = trimmed.split('=');
            const key = parts[0].trim();
            if (config.hasOwnProperty(key)) {
                updatedKeys.add(key);
                return `${key}=${config[key]}`;
            }
            return line;
        });

        Object.keys(config).forEach(key => {
            if (!updatedKeys.has(key)) {
                newLines.push(`${key}=${config[key]}`);
            }
        });

        fs.writeFileSync(envPath, newLines.join('\n'), 'utf8');
    } catch (_) {}

    // Update in memory
    Object.keys(config).forEach(key => {
        process.env[key] = config[key];
    });
};

// API: Status and Config Check
app.get('/api/status', async (req, res) => {
    const isNeonConfigured = !!(process.env.NEON_ORG_ID && process.env.NEON_API_KEY);
    const isSMTPConfigured = !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);

    let apiConnectionValid = false;
    let apiErrorMessage = '';

    if (isNeonConfigured) {
        try {
            const auth = getNeonAuth();
            const response = await fetch(`${getNeonApiUrl()}/activities/search/searchFields`, {
                method: 'GET',
                headers: {
                    'Authorization': `Basic ${auth}`,
                    'NEON-API-VERSION': '2.11',
                    'Content-Type': 'application/json'
                },
                signal: AbortSignal.timeout(5000)
            });

            if (response.ok) {
                apiConnectionValid = true;
            } else {
                apiErrorMessage = `API returned HTTP ${response.status} (${response.statusText})`;
            }
        } catch (err) {
            apiErrorMessage = `Connection failed: ${err.message}`;
        }
    }

    res.json({
        neonConfigured: isNeonConfigured,
        smtpConfigured: isSMTPConfigured,
        apiConnectionValid,
        apiErrorMessage,
        config: {
            neonOrgId: process.env.NEON_ORG_ID || '',
            neonApiUrl: getNeonApiUrl(),
            smtpHost: process.env.SMTP_HOST || '',
            smtpPort: process.env.SMTP_PORT || '587',
            smtpSecure: process.env.SMTP_SECURE === 'true',
            smtpUser: process.env.SMTP_USER || '',
            emailFrom: process.env.EMAIL_FROM || 'Neon CRM Dashboard <noreply@yourdomain.com>',
            emailRecipient: process.env.EMAIL_RECIPIENT || '',
            emailSchedule: process.env.EMAIL_SCHEDULE || '0 8 * * *',
            emailEnabled: process.env.EMAIL_ENABLED === 'true',
            emailReportType: process.env.EMAIL_REPORT_TYPE || 'all'
        }
    });
});

// API: Update Config
app.post('/api/config', (req, res) => {
    try {
        const {
            neonOrgId,
            neonApiKey,
            neonApiUrl,
            smtpHost,
            smtpPort,
            smtpSecure,
            smtpUser,
            smtpPass,
            emailFrom,
            emailRecipient,
            emailSchedule,
            emailEnabled,
            emailReportType
        } = req.body;

        const newConfig = {};
        if (neonOrgId !== undefined) newConfig.NEON_ORG_ID = neonOrgId.trim();
        if (neonApiKey !== undefined) newConfig.NEON_API_KEY = neonApiKey.trim();
        if (neonApiUrl !== undefined) newConfig.NEON_API_URL = neonApiUrl.trim();
        if (smtpHost !== undefined) newConfig.SMTP_HOST = smtpHost.trim();
        if (smtpPort !== undefined) newConfig.SMTP_PORT = smtpPort.toString();
        if (smtpSecure !== undefined) newConfig.SMTP_SECURE = smtpSecure.toString();
        if (smtpUser !== undefined) newConfig.SMTP_USER = smtpUser.trim();
        if (smtpPass !== undefined) newConfig.SMTP_PASS = smtpPass.trim();
        if (emailFrom !== undefined) newConfig.EMAIL_FROM = emailFrom.trim();
        if (emailRecipient !== undefined) newConfig.EMAIL_RECIPIENT = emailRecipient.trim();
        if (emailSchedule !== undefined) newConfig.EMAIL_SCHEDULE = emailSchedule.trim();
        if (emailEnabled !== undefined) newConfig.EMAIL_ENABLED = emailEnabled.toString();
        if (emailReportType !== undefined) newConfig.EMAIL_REPORT_TYPE = emailReportType.trim();

        updateEnvFile(newConfig);
        initializeScheduler();

        res.json({ success: true, message: 'Configuration updated successfully.' });
    } catch (err) {
        res.status(500).json({ success: false, message: `Failed to update configuration: ${err.message}` });
    }
});

// API: Fetch Events with Attendee Counts
const DASHBOARD_EVENTS_CACHE_TTL_MS = 5 * 60 * 1000;
let dashboardEventsCache = { timestamp: 0, events: [] };
let dashboardEventsInFlight = null;

app.get('/api/events', async (req, res) => {
    if (!process.env.NEON_ORG_ID || !process.env.NEON_API_KEY) {
        return res.status(503).json({ success: false, message: 'Neon CRM API not configured.' });
    }

    try {
        const isDefaultQuery = !req.query.after && !req.query.before;
        const forceRefresh = req.query.refresh === 'true';
        const now = Date.now();

        if (
            isDefaultQuery &&
            !forceRefresh &&
            dashboardEventsCache.timestamp > 0 &&
            now - dashboardEventsCache.timestamp < DASHBOARD_EVENTS_CACHE_TTL_MS
        ) {
            return res.json({ success: true, cached: true, events: dashboardEventsCache.events });
        }

        const runFetch = async () => {
            const auth = getNeonAuth();
            const apiBase = getNeonApiUrl();

            const searchFields = [];
            if (req.query.after) {
                searchFields.push({ field: 'Event Start Date', operator: 'GREATER_AND_EQUAL', value: req.query.after });
            }
            if (req.query.before) {
                searchFields.push({ field: 'Event Start Date', operator: 'LESS_AND_EQUAL', value: req.query.before });
            }
            if (searchFields.length === 0) {
                searchFields.push({ field: 'Event Start Date', operator: 'GREATER_THAN', value: '1970-01-01' });
            }

            let currentPage = 0;
            let totalPages = 1;
            let rawResults = [];

            while (currentPage < totalPages) {
                const response = await fetch(`${apiBase}/events/search`, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Basic ${auth}`,
                        'NEON-API-VERSION': '2.11',
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        searchFields,
                        outputFields: [
                            'Event ID',
                            'Event Name',
                            'Event Start Date',
                            'Event End Date',
                            'Event Capacity',
                            'Event Category Name',
                            'Event Registration Attendee Count',
                            'Registrants',
                            'Marked Attended'
                        ],
                        pagination: {
                            currentPage,
                            pageSize: 200,
                            sortColumn: 'Event Start Date',
                            sortDirection: 'DESC'
                        }
                    })
                });

                if (!response.ok) {
                    const errorText = await response.text();
                    throw new Error(`Neon API Error: HTTP ${response.status} - ${errorText}`);
                }

                const data = await response.json();
                rawResults = rawResults.concat(data.searchResults || []);
                totalPages = data.pagination ? data.pagination.totalPages : 1;
                currentPage++;
                if (currentPage >= 10) break;
            }

            const events = rawResults.map(item => ({
                'Event ID': item['Event ID'] || '',
                'Event Name': item['Event Name'] || 'Untitled Event',
                'Event Date': item['Event Start Date'] || '',
                'Event End Date': item['Event End Date'] || '',
                'Category': item['Event Category Name'] || '',
                'Capacity': item['Event Capacity'] ? parseInt(item['Event Capacity']) : null,
                'Registrants': parseInt(item['Registrants'] || item['Event Registration Attendee Count'] || '0', 10),
                'Attended': parseInt(item['Marked Attended'] || '0', 10)
            }));

            if (isDefaultQuery) {
                dashboardEventsCache = { timestamp: Date.now(), events };
            }
            console.log(`✅ [Events API] Fetched ${events.length} events.`);
            return events;
        };

        let events;
        if (isDefaultQuery) {
            if (!dashboardEventsInFlight) {
                dashboardEventsInFlight = runFetch().finally(() => {
                    dashboardEventsInFlight = null;
                });
            }
            events = await dashboardEventsInFlight;
        } else {
            events = await runFetch();
        }

        res.json({ success: true, cached: false, events });
    } catch (err) {
        console.error('❌ [Events API] Error:', err.message);
        res.status(500).json({ success: false, message: err.message });
    }
});

// API: Fetch Activities (Real or Mock)
const DASHBOARD_ACTIVITIES_CACHE_TTL_MS = 5 * 60 * 1000;
let dashboardActivitiesCache = { timestamp: 0, searchResults: [] };
let dashboardActivitiesInFlight = null;

app.get('/api/activities', async (req, res) => {
    const isMock = req.query.mock === 'true' || !process.env.NEON_ORG_ID || !process.env.NEON_API_KEY;
    const reportType = req.query.report || 'all';

    if (isMock) {
        const activities = generateMockActivities();
        let filtered = [...activities];
        if (req.query.status) {
            filtered = filtered.filter(a => a.Status.toLowerCase() === req.query.status.toLowerCase());
        }
        if (req.query.priority) {
            filtered = filtered.filter(a => a.Priority.toLowerCase() === req.query.priority.toLowerCase());
        }

        if (reportType === 'staff-activity') {
            filtered = filtered.filter(a => {
                const subject = a['Activity Subject'] || '';
                const type = a['Activity Type'] || '';
                return !subject.toLowerCase().includes('check-in') && type.toLowerCase() !== 'check-in';
            });
        }

        // Always exclude Store Self-Checkout from activities reports
        filtered = filtered.filter(a => {
            const subj = (a['Activity Subject'] || '').trim().toLowerCase();
            return !subj.startsWith('store self-checkout') && !subj.includes('store self-checkout');
        });

        return res.json({
            searchResults: filtered,
            pagination: {
                currentPage: 0,
                pageSize: 100,
                totalResults: filtered.length,
                totalPages: 1
            },
            mock: true
        });
    }

    try {
        const isDefaultQuery = !req.query.status && !req.query.priority && reportType === 'all';
        const forceRefresh = req.query.refresh === 'true';
        const now = Date.now();

        if (
            isDefaultQuery &&
            !forceRefresh &&
            dashboardActivitiesCache.timestamp > 0 &&
            now - dashboardActivitiesCache.timestamp < DASHBOARD_ACTIVITIES_CACHE_TTL_MS
        ) {
            return res.json({
                searchResults: dashboardActivitiesCache.searchResults,
                pagination: {
                    currentPage: 0,
                    pageSize: 100,
                    totalResults: dashboardActivitiesCache.searchResults.length,
                    totalPages: 1
                },
                cached: true,
                mock: false
            });
        }

        const runFetch = async () => {
            const auth = getNeonAuth();
            const apiBase = getNeonApiUrl();
            const searchFields = [];

            if (req.query.status) {
                searchFields.push({
                    field: 'Activity Status',
                    operator: 'EQUAL',
                    value: req.query.status
                });
            }
            if (req.query.priority) {
                searchFields.push({
                    field: 'Activity Priority',
                    operator: 'EQUAL',
                    value: req.query.priority
                });
            }

            if (reportType === 'staff-activity') {
                searchFields.push({
                    field: 'Activity Solicitation Method',
                    operator: 'NOT_EQUAL',
                    value: 'Check-In'
                });
            } else {
                if (searchFields.length === 0) {
                    searchFields.push({
                        field: 'Activity Start Date',
                        operator: 'GREATER_THAN',
                        value: '1970-01-01'
                    });
                }
            }

            let currentPage = 0;
            let totalPages = 1;
            let rawResults = [];

            while (currentPage < totalPages) {
                const body = {
                    searchFields,
                    outputFields: [
                        'Activity ID',
                        'Activity Subject',
                        'Activity Start Date',
                        'Activity Status',
                        'Activity Priority',
                        'Activity System User',
                        'Activity Contact Account ID',
                        'Account Name',
                        'Activity Solicitation Method',
                        'Activity Note'
                    ],
                    pagination: {
                        currentPage,
                        pageSize: 200,
                        sortColumn: 'Activity Start Date',
                        sortDirection: 'DESC'
                    }
                };

                await sleep(1100);
                let attempts = 3;
                let response;
                while (attempts > 0) {
                    response = await fetch(`${apiBase}/activities/search`, {
                        method: 'POST',
                        headers: {
                            'Authorization': `Basic ${auth}`,
                            'NEON-API-VERSION': '2.11',
                            'Content-Type': 'application/json'
                        },
                        body: JSON.stringify(body)
                    });

                    if (response.status === 429) {
                        attempts--;
                        const backoff = 2000 * (3 - attempts);
                        console.warn(`⚠️ [Activities API] Rate limited, retrying in ${backoff}ms (${attempts} attempts left)`);
                        await sleep(backoff);
                        continue;
                    }
                    break;
                }

                if (!response.ok) {
                    const errorText = await response.text();
                    throw new Error(`Neon API Error: HTTP ${response.status} - ${errorText}`);
                }

                const data = await response.json();
                rawResults = rawResults.concat(data.searchResults || []);
                totalPages = data.pagination ? data.pagination.totalPages : 1;
                currentPage++;
                if (currentPage >= 15) break;
            }

            let results = rawResults.map(item => ({
                'Activity ID': item['Activity ID'] || '',
                'Activity Subject': item['Activity Subject'] || 'Untitled Activity',
                'Activity Date': item['Activity Start Date'] || '',
                'Status': item['Activity Status'] || 'Pending',
                'Priority': item['Activity Priority'] || 'Normal',
                'Activity Type': item['Activity Solicitation Method'] || 'Activity',
                'Client ID': item['Activity Contact Account ID'] || '',
                'Client Name': item['Account Name'] || '',
                'Created By': item['Activity System User'] || '',
                'Activity Note': item['Activity Note'] || ''
            }));

            // Always exclude Store Self-Checkout, App Feedback, Funnel Stage Change, and SM Invoice audit logs
            results = results.filter(item => {
                const subj = (item['Activity Subject'] || '').trim().toLowerCase();
                return (
                    !subj.startsWith('store self-checkout') &&
                    !subj.includes('store self-checkout') &&
                    !subj.startsWith('app feedback') &&
                    !subj.startsWith('funnel stage change') &&
                    !subj.startsWith('sm invoice')
                );
            });

            if (reportType === 'staff-activity') {
                results = results.filter(item => {
                    const subject = item['Activity Subject'] || '';
                    return !subject.toLowerCase().includes('check-in');
                });
            }

            if (isDefaultQuery) {
                dashboardActivitiesCache = { timestamp: Date.now(), searchResults: results };
            }
            return results;
        };

        let searchResults;
        if (isDefaultQuery) {
            if (!dashboardActivitiesInFlight) {
                dashboardActivitiesInFlight = runFetch().finally(() => {
                    dashboardActivitiesInFlight = null;
                });
            }
            searchResults = await dashboardActivitiesInFlight;
        } else {
            searchResults = await runFetch();
        }

        res.json({
            searchResults,
            pagination: {
                currentPage: 0,
                pageSize: 100,
                totalResults: searchResults.length,
                totalPages: 1
            },
            cached: false,
            mock: false
        });
    } catch (err) {
        console.error('❌ [Activities API] Error:', err.message);
        res.status(500).json({ success: false, message: err.message });
    }
});

function formatDateToMMDDYY(dateStr) {
    if (!dateStr || typeof dateStr !== 'string') return dateStr || '';
    const clean = dateStr.trim();
    if (/^\d{2}-\d{2}-\d{2}$/.test(clean)) return clean;
    let d;
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
        d = new Date(clean + 'T00:00:00');
    } else if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(clean)) {
        const [m, day, y] = clean.split('/');
        d = new Date(parseInt(y, 10), parseInt(m, 10) - 1, parseInt(day, 10));
    } else {
        d = new Date(clean);
    }
    if (isNaN(d.getTime())) return dateStr;
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const yy = String(d.getFullYear()).slice(-2);
    return `${mm}-${dd}-${yy}`;
}

// Compile HTML email report helper
const compileEmailHTML = (rawActivities) => {
    const activities = (rawActivities || []).filter(a => {
        const subj = (a['Activity Subject'] || '').trim().toLowerCase();
        return (
            !subj.startsWith('store self-checkout') &&
            !subj.includes('store self-checkout') &&
            !subj.startsWith('app feedback') &&
            !subj.startsWith('funnel stage change')
        );
    });
    const total = activities.length;
    const completed = activities.filter(a => a.Status.toLowerCase() === 'completed').length;
    const pending = activities.filter(a => a.Status.toLowerCase() === 'pending' || a.Status.toLowerCase() === 'in progress').length;
    
    const now = new Date();
    now.setHours(0,0,0,0);
    const overdue = activities.filter(a => {
        const isPending = a.Status.toLowerCase() === 'pending' || a.Status.toLowerCase() === 'in progress';
        const isPast = new Date(a['Activity Date']) < now;
        return isPending && isPast;
    }).length;

    const criticalActivities = activities
        .filter(a => a.Status.toLowerCase() !== 'completed' && a.Status.toLowerCase() !== 'cancelled')
        .slice(0, 12);

    let tableRows = '';
    if (criticalActivities.length === 0) {
        tableRows = '<tr><td colspan="5" style="padding: 15px; text-align: center; color: #888;">No pending or critical activities found.</td></tr>';
    } else {
        criticalActivities.forEach(a => {
            const isOverdue = new Date(a['Activity Date']) < now;
            const dateColor = isOverdue ? '#ff3b30' : '#333';
            const dateWeight = isOverdue ? 'bold' : 'normal';
            
            let priorityBadge = '';
            if (a.Priority.toLowerCase() === 'high') {
                priorityBadge = `<span style="background-color: #ffebeb; color: #ff3b30; padding: 2px 6px; border-radius: 4px; font-size: 11px; font-weight: bold; border: 1px solid #ffd1d1;">High</span>`;
            } else if (a.Priority.toLowerCase() === 'low') {
                priorityBadge = `<span style="background-color: #f2f2f7; color: #8e8e93; padding: 2px 6px; border-radius: 4px; font-size: 11px; font-weight: bold;">Low</span>`;
            } else {
                priorityBadge = `<span style="background-color: #e5f6ff; color: #007aff; padding: 2px 6px; border-radius: 4px; font-size: 11px; font-weight: bold;">Normal</span>`;
            }

            tableRows += `
                <tr style="border-bottom: 1px solid #e5e5ea;">
                    <td style="padding: 10px; font-size: 13px; color: ${dateColor}; font-weight: ${dateWeight};">${formatDateToMMDDYY(a['Activity Date'])}</td>
                    <td style="padding: 10px; font-size: 13px; color: #1c1c1e; font-weight: bold;">${a['Activity Subject']}</td>
                    <td style="padding: 10px; font-size: 13px; color: #48484a;">${a['Activity Type']}</td>
                    <td style="padding: 10px; font-size: 13px; color: #48484a;">Member #${a['Client ID']}</td>
                    <td style="padding: 10px; text-align: center;">${priorityBadge}</td>
                </tr>
            `;
        });
    }

    return `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Neon CRM Activities Digest</title>
        </head>
        <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f6f6f6; margin: 0; padding: 20px; -webkit-font-smoothing: antialiased;">
            <table border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 12px; box-shadow: 0 4px 10px rgba(0,0,0,0.05); overflow: hidden; border: 1px solid #e5e5ea;">
                <tr>
                    <td style="background: linear-gradient(135deg, #0b0914 0%, #1e133d 100%); padding: 30px; text-align: center;">
                        <h1 style="color: #00f2fe; margin: 0; font-size: 24px; font-weight: bold; letter-spacing: 0.5px; text-shadow: 0 0 10px rgba(0,242,254,0.3);">Neon CRM Dashboard</h1>
                        <p style="color: #ff007f; margin: 5px 0 0 0; font-size: 14px; font-weight: 600; text-transform: uppercase; letter-spacing: 1px;">Daily Activities Digest</p>
                    </td>
                </tr>
                <tr>
                    <td style="padding: 20px;">
                        <table border="0" cellpadding="0" cellspacing="0" width="100%">
                            <tr>
                                <td width="31%" style="background-color: #f8f9fa; border-radius: 8px; padding: 15px; text-align: center; border: 1px solid #e5e5ea;">
                                    <div style="font-size: 11px; text-transform: uppercase; color: #8e8e93; font-weight: bold; letter-spacing: 0.5px;">Total Logged</div>
                                    <div style="font-size: 24px; font-weight: bold; color: #1c1c1e; margin-top: 5px;">${total}</div>
                                </td>
                                <td width="3%">&nbsp;</td>
                                <td width="31%" style="background-color: #fff9e6; border-radius: 8px; padding: 15px; text-align: center; border: 1px solid #ffeeba;">
                                    <div style="font-size: 11px; text-transform: uppercase; color: #b78103; font-weight: bold; letter-spacing: 0.5px;">Pending</div>
                                    <div style="font-size: 24px; font-weight: bold; color: #b78103; margin-top: 5px;">${pending}</div>
                                </td>
                                <td width="3%">&nbsp;</td>
                                <td width="31%" style="background-color: #ffebeb; border-radius: 8px; padding: 15px; text-align: center; border: 1px solid #ffd1d1;">
                                    <div style="font-size: 11px; text-transform: uppercase; color: #ff3b30; font-weight: bold; letter-spacing: 0.5px;">Overdue</div>
                                    <div style="font-size: 24px; font-weight: bold; color: #ff3b30; margin-top: 5px;">${overdue}</div>
                                </td>
                            </tr>
                        </table>
                    </td>
                </tr>
                <tr>
                    <td style="padding: 0 20px 10px 20px;">
                        <h2 style="font-size: 16px; color: #1c1c1e; margin: 0; border-bottom: 2px solid #e5e5ea; padding-bottom: 8px;">Critical / Pending Activities</h2>
                    </td>
                </tr>
                <tr>
                    <td style="padding: 0 20px 20px 20px;">
                        <table border="0" cellpadding="0" cellspacing="0" width="100%" style="border-collapse: collapse;">
                            <thead>
                                <tr style="border-bottom: 2px solid #e5e5ea; text-align: left;">
                                    <th style="padding: 8px 10px; font-size: 12px; text-transform: uppercase; color: #8e8e93;">Date</th>
                                    <th style="padding: 8px 10px; font-size: 12px; text-transform: uppercase; color: #8e8e93;">Subject</th>
                                    <th style="padding: 8px 10px; font-size: 12px; text-transform: uppercase; color: #8e8e93;">Type</th>
                                    <th style="padding: 8px 10px; font-size: 12px; text-transform: uppercase; color: #8e8e93;">Member ID</th>
                                    <th style="padding: 8px 10px; font-size: 12px; text-transform: uppercase; color: #8e8e93; text-align: center;">Priority</th>
                                </tr>
                            </thead>
                            <tbody>
                                ${tableRows}
                            </tbody>
                        </table>
                    </td>
                </tr>
                <tr>
                    <td style="background-color: #f8f9fa; padding: 20px; text-align: center; font-size: 12px; color: #8e8e93; border-top: 1px solid #e5e5ea;">
                        <p style="margin: 0;">This report was automatically compiled by the Social Medium Neon Activities Server.</p>
                        <p style="margin: 5px 0 0 0;">Date generated: ${new Date().toLocaleString()}</p>
                    </td>
                </tr>
            </table>
        </body>
        </html>
    `;
};

// API: Send Report Manually
app.post('/api/send-report', async (req, res) => {
    try {
        const isMock = !process.env.NEON_ORG_ID || !process.env.NEON_API_KEY;
        const recipient = process.env.EMAIL_RECIPIENT;
        
        if (!recipient) {
            return res.status(400).json({ success: false, message: 'Recipient email is not configured in settings.' });
        }

        if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) {
            return res.status(400).json({ success: false, message: 'SMTP credentials are not configured in settings.' });
        }

        const reportType = process.env.EMAIL_REPORT_TYPE || 'all';
        let activities = [];

        if (isMock) {
            activities = generateMockActivities();
            if (reportType === 'staff-activity') {
                activities = activities.filter(a => {
                    const subject = a['Activity Subject'] || '';
                    const type = a['Activity Type'] || '';
                    return !subject.toLowerCase().includes('check-in') && type.toLowerCase() !== 'check-in';
                });
            }
        } else {
            const auth = getNeonAuth();
            const apiBase = getNeonApiUrl();
            const searchFields = [];

            if (reportType === 'staff-activity') {
                searchFields.push({
                    field: 'Activity Solicitation Method',
                    operator: 'NOT_EQUAL',
                    value: 'Check-In'
                });
            } else {
                searchFields.push({
                    field: 'Activity Start Date',
                    operator: 'GREATER_THAN',
                    value: '1970-01-01'
                });
            }

            let currentPage = 0;
            let totalPages = 1;
            let rawResults = [];

            while (currentPage < totalPages) {
                const response = await fetch(`${apiBase}/activities/search`, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Basic ${auth}`,
                        'NEON-API-VERSION': '2.11',
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        searchFields,
                        outputFields: [
                            'Activity ID',
                            'Activity Subject',
                            'Activity Start Date',
                            'Activity Status',
                            'Activity Priority',
                            'Activity System User',
                            'Activity Contact Account ID',
                            'Account Name',
                            'Activity Solicitation Method',
                            'Activity Note'
                        ],
                        pagination: {
                            currentPage,
                            pageSize: 200,
                            sortColumn: 'Activity Start Date',
                            sortDirection: 'DESC'
                        }
                    })
                });

                if (!response.ok) {
                    throw new Error(`Failed to retrieve live activities for email report: HTTP ${response.status}`);
                }

                const data = await response.json();
                rawResults = rawResults.concat(data.searchResults || []);
                totalPages = data.pagination ? data.pagination.totalPages : 1;
                currentPage++;
                if (currentPage >= 15) break;
            }

            activities = rawResults.map(item => ({
                'Activity ID': item['Activity ID'] || '',
                'Activity Subject': item['Activity Subject'] || 'Untitled Activity',
                'Activity Date': item['Activity Start Date'] || '',
                'Status': item['Activity Status'] || 'Pending',
                'Priority': item['Activity Priority'] || 'Normal',
                'Activity Type': item['Activity Solicitation Method'] || 'Activity',
                'Client ID': item['Activity Contact Account ID'] || '',
                'Client Name': item['Account Name'] || '',
                'Created By': item['Activity System User'] || '',
                'Activity Note': item['Activity Note'] || ''
            }));

            if (reportType === 'staff-activity') {
                activities = activities.filter(item => {
                    const subject = item['Activity Subject'] || '';
                    return !subject.toLowerCase().includes('check-in');
                });
            }
        }

        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: parseInt(process.env.SMTP_PORT || '587'),
            secure: process.env.SMTP_SECURE === 'true',
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            }
        });

        const htmlContent = compileEmailHTML(activities);
        await transporter.sendMail({
            from: process.env.EMAIL_FROM || '"Neon CRM Dashboard" <noreply@yourdomain.com>',
            to: recipient,
            subject: `Neon CRM Activities Summary - ${new Date().toLocaleDateString()}`,
            html: htmlContent
        });

        res.json({ success: true, message: `Report successfully emailed to ${recipient}.` });
    } catch (err) {
        res.status(500).json({ success: false, message: `Email failed to send: ${err.message}` });
    }
});

// Initialize Background Scheduler
const initializeScheduler = () => {
    if (activeCronJob) {
        activeCronJob.stop();
        activeCronJob = null;
        console.log('Stopped existing background report cron job.');
    }

    const enabled = process.env.EMAIL_ENABLED === 'true';
    const schedule = process.env.EMAIL_SCHEDULE || '0 8 * * *';
    const recipient = process.env.EMAIL_RECIPIENT;

    if (enabled && recipient) {
        if (cron.validate(schedule)) {
            activeCronJob = cron.schedule(schedule, async () => {
                const reportType = process.env.EMAIL_REPORT_TYPE || 'all';
                console.log(`[Scheduler] Running scheduled email dispatch (${reportType}) to ${recipient}...`);
                try {
                    const isMock = !process.env.NEON_ORG_ID || !process.env.NEON_API_KEY;
                    let activities = [];
                    
                    if (isMock) {
                        activities = generateMockActivities();
                        if (reportType === 'staff-activity') {
                            activities = activities.filter(a => {
                                const subject = a['Activity Subject'] || '';
                                const type = a['Activity Type'] || '';
                                return !subject.toLowerCase().includes('check-in') && type.toLowerCase() !== 'check-in';
                            });
                        }
                    } else {
                        const auth = getNeonAuth();
                        const apiBase = getNeonApiUrl();
                        const searchFields = [];

                        if (reportType === 'staff-activity') {
                            searchFields.push({
                                field: 'Activity Solicitation Method',
                                operator: 'NOT_EQUAL',
                                value: 'Check-In'
                            });
                        } else {
                            searchFields.push({
                                field: 'Activity Start Date',
                                operator: 'GREATER_THAN',
                                value: '1970-01-01'
                            });
                        }

                        let currentPage = 0;
                        let totalPages = 1;
                        let rawResults = [];

                        while (currentPage < totalPages) {
                            const response = await fetch(`${apiBase}/activities/search`, {
                                method: 'POST',
                                headers: {
                                    'Authorization': `Basic ${auth}`,
                                    'NEON-API-VERSION': '2.11',
                                    'Content-Type': 'application/json'
                                },
                                body: JSON.stringify({
                                    searchFields,
                                    outputFields: [
                                        'Activity ID',
                                        'Activity Subject',
                                        'Activity Start Date',
                                        'Activity Status',
                                        'Activity Priority',
                                        'Activity System User',
                                        'Activity Contact Account ID',
                                        'Account Name',
                                        'Activity Solicitation Method',
                                        'Activity Note'
                                    ],
                                    pagination: {
                                        currentPage,
                                        pageSize: 200,
                                        sortColumn: 'Activity Start Date',
                                        sortDirection: 'DESC'
                                    }
                                })
                            });

                            if (response.ok) {
                                const data = await response.json();
                                rawResults = rawResults.concat(data.searchResults || []);
                                totalPages = data.pagination ? data.pagination.totalPages : 1;
                                currentPage++;
                            } else {
                                break;
                            }
                            if (currentPage >= 15) break;
                        }

                        activities = rawResults.map(item => ({
                            'Activity ID': item['Activity ID'] || '',
                            'Activity Subject': item['Activity Subject'] || 'Untitled Activity',
                            'Activity Date': item['Activity Start Date'] || '',
                            'Status': item['Activity Status'] || 'Pending',
                            'Priority': item['Activity Priority'] || 'Normal',
                            'Activity Type': item['Activity Solicitation Method'] || 'Activity',
                            'Client ID': item['Activity Contact Account ID'] || '',
                            'Client Name': item['Account Name'] || '',
                            'Created By': item['Activity System User'] || '',
                            'Activity Note': item['Activity Note'] || ''
                        }));

                        if (reportType === 'staff-activity') {
                            activities = activities.filter(item => {
                                const subject = item['Activity Subject'] || '';
                                return !subject.toLowerCase().includes('check-in');
                            });
                        }
                    }

                    const transporter = nodemailer.createTransport({
                        host: process.env.SMTP_HOST,
                        port: parseInt(process.env.SMTP_PORT || '587'),
                        secure: process.env.SMTP_SECURE === 'true',
                        auth: {
                            user: process.env.SMTP_USER,
                            pass: process.env.SMTP_PASS
                        }
                    });

                    const htmlContent = compileEmailHTML(activities);
                    await transporter.sendMail({
                        from: process.env.EMAIL_FROM || '"Neon CRM Dashboard" <noreply@yourdomain.com>',
                        to: recipient,
                        subject: `Neon CRM Activities Summary (Scheduled) - ${new Date().toLocaleDateString()}`,
                        html: htmlContent
                    });
                    console.log(`[Scheduler] Successfully sent scheduled digest email to ${recipient}`);
                } catch (err) {
                    console.error('[Scheduler] Failed to dispatch scheduled email:', err.message);
                }
            });
            console.log(`[Scheduler] Active and scheduled with cron expression: "${schedule}" to recipient: "${recipient}"`);
        } else {
            console.error(`[Scheduler] Invalid cron expression: "${schedule}". Scheduler disabled.`);
        }
    } else {
        console.log('[Scheduler] Background email scheduler is disabled (or recipient not configured).');
    }
};

// ============================================================================
// Attendance Reports & Member Retention Funnel API
// ============================================================================
const RETENTION_FIELD_META_TTL_MS = 30 * 60 * 1000; // 30 minutes
const RETENTION_REPORTS_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

let retentionFieldMetaCache = { timestamp: 0, meta: null };
let retentionReportsCache = {
    timestamp: 0,
    generatedAt: null,
    referenceDate: null,
    fieldMeta: null,
    missingFields: [],
    recordsById: new Map(), // accountId -> full internal participant record (with allCheckIns)
    summary: null
};
let retentionBuildInFlight = null;

async function neonFetchWithRetry(url, options = {}, maxAttempts = 4) {
    const auth = getNeonAuth();
    const headers = {
        'Authorization': `Basic ${auth}`,
        'NEON-API-VERSION': '2.11',
        'Content-Type': 'application/json',
        ...(options.headers || {})
    };

    let attempt = 0;
    while (attempt < maxAttempts) {
        attempt++;
        const response = await fetch(url, { ...options, headers });
        if (response.status === 429 && attempt < maxAttempts) {
            const backoff = 1200 * attempt;
            console.warn(`⚠️ [Retention API] Rate limited (429) on ${url}, retrying in ${backoff}ms (${attempt}/${maxAttempts})`);
            await sleep(backoff);
            continue;
        }
        return response;
    }
    throw new Error(`Exceeded retry attempts for Neon API: ${url}`);
}

/**
 * Auto-discovers Neon One Account Custom Field IDs and option IDs by exact name.
 * Targets: Verified, Funnel Stage, Lead Status, Outreach Cooldown Until, Photo Album URL, Interests.
 */
async function getRetentionFieldMeta(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && retentionFieldMetaCache.meta && (now - retentionFieldMetaCache.timestamp < RETENTION_FIELD_META_TTL_MS)) {
        return retentionFieldMetaCache.meta;
    }

    const apiBase = getNeonApiUrl();
    const response = await neonFetchWithRetry(`${apiBase}/customFields?category=Account`, { method: 'GET' });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to discover Neon Account Custom Fields: HTTP ${response.status} - ${errText}`);
    }

    const rawFields = await response.json();
    const fieldsList = Array.isArray(rawFields) ? rawFields : (rawFields?.customFields || []);

    const indexField = (targetName) => {
        const needle = targetName.toLowerCase();
        const found = fieldsList.find(f =>
            String(f.name || '').trim().toLowerCase() === needle ||
            String(f.displayName || '').trim().toLowerCase() === needle
        );
        if (!found) return null;

        const options = Array.isArray(found.optionValues)
            ? found.optionValues.map(opt => ({
                id: String(opt.id),
                name: String(opt.name || '').trim()
            }))
            : [];
        const optionsByName = {};
        for (const opt of options) {
            optionsByName[opt.name.toLowerCase()] = opt;
        }

        return {
            id: String(found.id),
            name: String(found.name || targetName).trim(),
            displayName: String(found.displayName || found.name || targetName).trim(),
            displayType: found.displayType || null,
            dataType: found.dataType || null,
            options,
            optionsByName
        };
    };

    const meta = {
        verified: indexField('Verified'),
        funnelStage: indexField('Funnel Stage'),
        leadStatus: indexField('Lead Status'),
        outreachCooldownUntil: indexField('Outreach Cooldown Until'),
        photoAlbumUrl: indexField('Photo Album URL'),
        staffNotes: indexField('Staff Notes'),
        minor: indexField('Minor'),
        pointOfContact: indexField('Point of Contact'),
        specialInterests: indexField('Special Interests'),
        interests: indexField('Interests'),
        customInterests: indexField('Custom Interests'),
        tapCard: indexField('Tap Card'),
        buddyBucks: indexField('Buddy Bucks'),
        buddyBubble: indexField('Buddy Bubble'),
        secretBubble: indexField('Secret Bubble')
    };

    const missingFields = [];
    if (!meta.verified) missingFields.push('Verified');
    if (!meta.funnelStage) missingFields.push('Funnel Stage');
    if (!meta.leadStatus) missingFields.push('Lead Status');
    if (!meta.outreachCooldownUntil) missingFields.push('Outreach Cooldown Until');
    if (!meta.photoAlbumUrl) missingFields.push('Photo Album URL');
    if (!meta.staffNotes) missingFields.push('Staff Notes');

    meta.missingFields = missingFields;

    retentionFieldMetaCache = { timestamp: now, meta };
    console.log(
        `[Retention API] Discovered Neon custom fields: Verified=${meta.verified?.id || 'MISSING'}, ` +
        `Funnel Stage=${meta.funnelStage?.id || 'MISSING'}, Lead Status=${meta.leadStatus?.id || 'MISSING'}, ` +
        `Outreach Cooldown Until=${meta.outreachCooldownUntil?.id || 'MISSING'}, ` +
        `Photo Album URL=${meta.photoAlbumUrl?.id || 'MISSING'}, Staff Notes=${meta.staffNotes?.id || 'MISSING'}, ` +
        `Point of Contact=${meta.pointOfContact?.id || 'MISSING'}`
    );

    return meta;
}

function summarizeRetentionRecords(recordsById) {
    const counts = {
        hot: 0,
        new: 0,
        lmbnt: 0,
        lqbnt: 0,
        atbnty: 0,
        snoozed: 0,
        nope: 0,
        active: 0,
        neverCheckedIn: 0,
        returnedHot: 0,
        needsFollowUpHot: 0,
        knownInQueues: 0,
        unknownInQueues: 0
    };

    for (const rec of recordsById.values()) {
        if (rec.bucket === 'active') {
            if (rec.allCheckIns.length > 0) {
                counts.active++;
            } else {
                counts.neverCheckedIn++;
            }
        } else if (counts[rec.bucket] !== undefined) {
            counts[rec.bucket]++;
        }
        if (rec.bucket === 'hot') {
            if (rec.returnedSinceOutreach) counts.returnedHot++;
            if (rec.needsFollowUp) counts.needsFollowUpHot++;
        }
        if (
            rec.bucket === 'hot' ||
            rec.bucket === 'new' ||
            rec.bucket === 'lmbnt' ||
            rec.bucket === 'lqbnt' ||
            rec.bucket === 'atbnty'
        ) {
            if (rec.verified === 'Known') counts.knownInQueues++;
            else counts.unknownInQueues++;
        }
    }

    return {
        totalAccounts: recordsById.size,
        totalTracked: recordsById.size - counts.neverCheckedIn,
        actionableTotal: counts.hot + counts.new + counts.lmbnt + counts.lqbnt + counts.atbnty,
        counts
    };
}

function toClientParticipant(rec) {
    return {
        accountId: rec.accountId,
        firstName: rec.firstName,
        lastName: rec.lastName,
        preferredName: rec.preferredName,
        name: rec.name,
        email: rec.email,
        phone: rec.phone,
        membershipStatus: rec.membershipStatus,
        verified: rec.verified,
        verifiedRaw: rec.verifiedRaw,
        funnelStage: rec.funnelStage,
        leadStatus: rec.leadStatus,
        outreachCooldownUntil: rec.outreachCooldownUntil,
        outreachCooldownFormatted: rec.outreachCooldownUntil ? formatISOToMMDDYY(rec.outreachCooldownUntil) : '',
        photoAlbumUrl: rec.photoAlbumUrl,
        staffNotes: rec.staffNotes || '',
        pinnedNote: rec.pinnedNote || '',
        minor: rec.minor || '',
        isMinor: rec.minor === 'Yes',
        pointOfContact: rec.pointOfContact || '',
        specialInterests: rec.specialInterests || [],
        interests: rec.interests,
        customInterests: rec.customInterests || '',
        tapCard: rec.tapCard || '',
        buddyBucks: typeof rec.buddyBucks === 'number' ? rec.buddyBucks : null,
        buddyBubble: rec.buddyBubble || { buddies: [], customBubbles: [] },
        secretBubble: rec.secretBubble || [],
        totalCheckIns: rec.allCheckIns.length,
        firstCheckInDate: rec.firstCheckInDate || null,
        firstCheckInDateFormatted: rec.firstCheckInDate ? formatISOToMMDDYY(rec.firstCheckInDate) : '',
        daysSinceFirstCheckIn: rec.daysSinceFirstCheckIn ?? null,
        lastCheckInDate: rec.lastCheckInDate,
        lastCheckInDateFormatted: rec.lastCheckInDate ? formatISOToMMDDYY(rec.lastCheckInDate) : '',
        lastCheckInSubject: rec.lastCheckInSubject,
        lastCheckInType: rec.lastCheckInType,
        recentCheckIns: rec.allCheckIns.slice(0, 5),
        daysSinceLastCheckIn: rec.daysSinceLastCheckIn,
        totalActivitiesCount: (rec.recentActivities || []).length,
        lastActivityDate: rec.lastActivityDate || null,
        lastActivityDateFormatted: rec.lastActivityDate ? formatISOToMMDDYY(rec.lastActivityDate) : '',
        lastActivitySubject: rec.lastActivitySubject || '',
        recentActivities: (rec.recentActivities || []).slice(0, 5),
        outreachAttemptsCount: rec.outreachAttemptsCount,
        lastOutreachDate: rec.lastOutreachDate,
        lastOutreachDateFormatted: rec.lastOutreachDate ? formatISOToMMDDYY(rec.lastOutreachDate) : '',
        lastOutreachSubject: rec.lastOutreachSubject,
        lastOutreachNote: rec.lastOutreachNote,
        lastOutreachChannel: rec.lastOutreachChannel,
        recentOutreach: rec.recentOutreach.slice(0, 5),
        daysSinceLastOutreach: rec.daysSinceLastOutreach,
        returnedSinceOutreach: rec.returnedSinceOutreach,
        needsFollowUp: rec.needsFollowUp,
        cooldownActive: rec.cooldownActive,
        cooldownExpired: rec.cooldownExpired,
        recommendedCooldownDays: rec.recommendedCooldownDays,
        rollingBucket: rec.rollingBucket,
        bucket: rec.bucket
    };
}

function sortRetentionParticipants(participants) {
    const bucketOrder = { hot: 0, new: 1, lmbnt: 2, lqbnt: 3, atbnty: 4, snoozed: 5, nope: 6, active: 7 };
    return [...participants].sort((a, b) => {
        const bo = (bucketOrder[a.bucket] ?? 9) - (bucketOrder[b.bucket] ?? 9);
        if (bo !== 0) return bo;

        if (a.bucket === 'hot') {
            if (a.returnedSinceOutreach !== b.returnedSinceOutreach) {
                return a.returnedSinceOutreach ? -1 : 1;
            }
            if (a.needsFollowUp !== b.needsFollowUp) {
                return a.needsFollowUp ? -1 : 1;
            }
            const aDays = a.daysSinceLastOutreach ?? 9999;
            const bDays = b.daysSinceLastOutreach ?? 9999;
            if (aDays !== bDays) return bDays - aDays;
        }

        if (a.bucket === 'new') {
            const aFirst = a.daysSinceFirstCheckIn ?? 9999;
            const bFirst = b.daysSinceFirstCheckIn ?? 9999;
            if (aFirst !== bFirst) return aFirst - bFirst;
        }

        if (a.bucket === 'snoozed') {
            const aCd = a.outreachCooldownUntil || '9999-12-31';
            const bCd = b.outreachCooldownUntil || '9999-12-31';
            if (aCd !== bCd) return aCd.localeCompare(bCd);
        }

        const aCheck = a.daysSinceLastCheckIn ?? 99999;
        const bCheck = b.daysSinceLastCheckIn ?? 99999;
        if (aCheck !== bCheck) return aCheck - bCheck;

        return a.name.localeCompare(b.name);
    });
}

function recomputeRecord(rec, todayISO) {
    const metrics = computeRetentionMetrics({
        funnelStage: rec.funnelStage,
        leadStatus: rec.leadStatus,
        outreachCooldownUntil: rec.outreachCooldownUntil,
        checkIns: rec.allCheckIns,
        lastOutreachDate: rec.lastOutreachDate
    }, todayISO);

    rec.bucket = metrics.bucket;
    rec.rollingBucket = metrics.rollingBucket;
    rec.daysSinceLastCheckIn = metrics.daysSinceLastCheckIn;
    rec.lastCheckInDate = metrics.lastCheckInDate;
    rec.daysSinceFirstCheckIn = metrics.daysSinceFirstCheckIn;
    rec.firstCheckInDate = metrics.firstCheckInDate;
    rec.daysSinceLastOutreach = metrics.daysSinceLastOutreach;
    rec.returnedSinceOutreach = metrics.returnedSinceOutreach;
    rec.needsFollowUp = metrics.needsFollowUp;
    rec.cooldownActive = metrics.cooldownActive;
    rec.cooldownExpired = metrics.cooldownExpired;
    rec.outreachCooldownUntil = metrics.outreachCooldownUntil;
    rec.recommendedCooldownDays = metrics.recommendedCooldownDays;
    return rec;
}

async function fetchPaginatedNeonSearch(endpointPath, searchFields, outputFields, options = {}) {
    const apiBase = getNeonApiUrl();
    const pageSize = options.pageSize || 200;
    const maxPages = options.maxPages || 40;
    const delayMs = options.delayMs ?? 260;

    let currentPage = 0;
    let totalPages = 1;
    const allResults = [];

    while (currentPage < totalPages && currentPage < maxPages) {
        if (currentPage > 0 && delayMs > 0) {
            await sleep(delayMs);
        }
        const pagination = { currentPage, pageSize };
        if (options.sortColumn) {
            pagination.sortColumn = options.sortColumn;
            pagination.sortDirection = options.sortDirection || 'DESC';
        }

        const response = await neonFetchWithRetry(`${apiBase}${endpointPath}`, {
            method: 'POST',
            body: JSON.stringify({
                searchFields,
                outputFields,
                pagination
            })
        });

        if (!response.ok) {
            const errText = await response.text();
            throw new Error(`Neon search ${endpointPath} failed: HTTP ${response.status} - ${errText}`);
        }

        const data = await response.json();
        const rows = Array.isArray(data.searchResults) ? data.searchResults : [];
        allResults.push(...rows);
        totalPages = data.pagination?.totalPages ?? 1;
        currentPage++;
    }

    return allResults;
}

async function buildRetentionReportsCache(forceFieldMeta = false) {
    if (!process.env.NEON_ORG_ID || !process.env.NEON_API_KEY) {
        throw new Error('Neon CRM API credentials are not configured on the backend proxy.');
    }

    const startTime = Date.now();
    const todayISO = getLocalDateString();
    const meta = await getRetentionFieldMeta(forceFieldMeta);

    // 1. Single-pass fetch of ALL Neon activities (Check-Ins, Retention Outreach, and General Staff Activities)
    const allActivityRows = await fetchPaginatedNeonSearch(
        '/activities/search',
        [{ field: 'Activity Start Date', operator: 'GREATER_THAN', value: '1970-01-01' }],
        [
            'Activity ID',
            'Activity Subject',
            'Activity Start Date',
            'Activity Status',
            'Activity Contact Account ID',
            'Account Name',
            'Activity Solicitation Method',
            'Activity System User',
            'Activity Note'
        ],
        { pageSize: 200, maxPages: 45, sortColumn: 'Activity Start Date', sortDirection: 'DESC', delayMs: 240 }
    );

    // 2. Fetch Individual Accounts with standard fields + Pinned Note + discovered custom fields (by numeric ID)
    const accountOutputFields = [
        'Account ID',
        'First Name',
        'Last Name',
        'Preferred Name',
        'Email 1',
        'Phone 1 Full Number (F)',
        'SMS/MMS Number',
        'Account Current Membership Status',
        'Pinned Note'
    ];
    if (meta.verified?.id) accountOutputFields.push(Number(meta.verified.id));
    if (meta.funnelStage?.id) accountOutputFields.push(Number(meta.funnelStage.id));
    if (meta.leadStatus?.id) accountOutputFields.push(Number(meta.leadStatus.id));
    if (meta.outreachCooldownUntil?.id) accountOutputFields.push(Number(meta.outreachCooldownUntil.id));
    if (meta.photoAlbumUrl?.id) accountOutputFields.push(Number(meta.photoAlbumUrl.id));
    if (meta.staffNotes?.id) accountOutputFields.push(Number(meta.staffNotes.id));
    if (meta.minor?.id) accountOutputFields.push(Number(meta.minor.id));
    if (meta.pointOfContact?.id) accountOutputFields.push(Number(meta.pointOfContact.id));
    if (meta.specialInterests?.id) accountOutputFields.push(Number(meta.specialInterests.id));
    if (meta.interests?.id) accountOutputFields.push(Number(meta.interests.id));
    if (meta.customInterests?.id) accountOutputFields.push(Number(meta.customInterests.id));
    if (meta.tapCard?.id) accountOutputFields.push(Number(meta.tapCard.id));
    if (meta.buddyBucks?.id) accountOutputFields.push(Number(meta.buddyBucks.id));
    if (meta.buddyBubble?.id) accountOutputFields.push(Number(meta.buddyBubble.id));
    if (meta.secretBubble?.id) accountOutputFields.push(Number(meta.secretBubble.id));

    const accountRows = await fetchPaginatedNeonSearch(
        '/accounts/search',
        [{ field: 'Account Type', operator: 'EQUAL', value: 'Individual' }],
        accountOutputFields,
        { pageSize: 200, maxPages: 25, delayMs: 240 }
    );

    // Classify every activity into Check-Ins, Retention Outreach, or General Staff Activities (excluding custom app logs)
    const checkInsByAccount = new Map();
    const outreachByAccount = new Map();
    const generalActivitiesByAccount = new Map();
    const seenActivityKeys = new Set();

    let totalCheckInsMatched = 0;
    let totalOutreachMatched = 0;
    let totalGeneralMatched = 0;

    for (const row of allActivityRows) {
        const actId = String(row['Activity ID'] || '').trim();
        const accountId = String(row['Activity Contact Account ID'] || '').trim();
        if (!accountId) continue;

        const dedupeKey = actId ? `${actId}:${accountId}` : `${accountId}:${row['Activity Start Date']}:${row['Activity Subject']}`;
        if (seenActivityKeys.has(dedupeKey)) continue;
        seenActivityKeys.add(dedupeKey);

        const isoDate = parseFlexibleDateToISO(row['Activity Start Date']);
        if (!isoDate) continue;

        // A. Space & Club Check-Ins
        const classified = classifyCheckInActivity(row);
        if (classified.isCheckIn) {
            totalCheckInsMatched++;
            if (!checkInsByAccount.has(accountId)) {
                checkInsByAccount.set(accountId, []);
            }
            checkInsByAccount.get(accountId).push({
                activityId: actId,
                date: isoDate,
                dateFormatted: formatISOToMMDDYY(isoDate),
                subject: String(row['Activity Subject'] || classified.label).trim(),
                type: classified.kind
            });
            continue;
        }

        // B. Retention Outreach logs
        if (isRetentionOutreachActivity(row)) {
            totalOutreachMatched++;
            if (!outreachByAccount.has(accountId)) {
                outreachByAccount.set(accountId, []);
            }
            outreachByAccount.get(accountId).push({
                activityId: actId,
                date: isoDate,
                dateFormatted: formatISOToMMDDYY(isoDate),
                subject: String(row['Activity Subject'] || '').trim(),
                note: String(row['Activity Note'] || '').trim(),
                channel: String(row['Activity Solicitation Method'] || '').trim(),
                staffName: String(row['Activity System User'] || '').trim()
            });
            continue;
        }

        // C. General Staff / Human Activities (excludes Store Self-Checkout, Volunteer Service, Tool Certs, etc.)
        if (isGeneralStaffActivity(row)) {
            totalGeneralMatched++;
            if (!generalActivitiesByAccount.has(accountId)) {
                generalActivitiesByAccount.set(accountId, []);
            }
            generalActivitiesByAccount.get(accountId).push({
                activityId: actId,
                date: isoDate,
                dateFormatted: formatISOToMMDDYY(isoDate),
                subject: String(row['Activity Subject'] || '').trim(),
                note: String(row['Activity Note'] || '').trim(),
                method: String(row['Activity Solicitation Method'] || '').trim(),
                status: String(row['Activity Status'] || '').trim(),
                staffName: String(row['Activity System User'] || '').trim()
            });
        }
    }

    // Sort all per-account timelines newest first
    for (const list of checkInsByAccount.values()) {
        list.sort((a, b) => b.date.localeCompare(a.date));
    }
    for (const list of outreachByAccount.values()) {
        list.sort((a, b) => b.date.localeCompare(a.date));
    }
    for (const list of generalActivitiesByAccount.values()) {
        list.sort((a, b) => b.date.localeCompare(a.date));
    }

    // Index accounts by accountId
    const accountsById = new Map();
    for (const row of accountRows) {
        const accountId = String(row['Account ID'] || '').trim();
        if (accountId) {
            accountsById.set(accountId, row);
        }
    }

    const recordsById = new Map();
    const verifiedKey = meta.verified?.displayName || 'Verified';
    const funnelKey = meta.funnelStage?.displayName || 'Funnel Stage';
    const leadKey = meta.leadStatus?.displayName || 'Lead Status';
    const cooldownKey = meta.outreachCooldownUntil?.displayName || 'Outreach Cooldown Until';
    const photoKey = meta.photoAlbumUrl?.displayName || 'Photo Album URL';
    const staffNotesKey = meta.staffNotes?.displayName || 'Staff Notes';
    const minorKey = meta.minor?.displayName || 'Minor';
    const pointOfContactKey = meta.pointOfContact?.displayName || 'Point of Contact';
    const pointOfContactFallbackKey = meta.pointOfContact?.name || 'Point of Contact';
    const specialInterestsKey = meta.specialInterests?.displayName || 'Special Interests';
    const interestsKey = meta.interests?.displayName || 'Interests';
    const customInterestsKey = meta.customInterests?.displayName || 'Custom Interests';
    const tapCardKey = meta.tapCard?.displayName || 'Tap Card';
    const buddyBucksKey = meta.buddyBucks?.displayName || 'Buddy Bucks';
    const buddyBubbleKey = meta.buddyBubble?.displayName || 'Buddy Bubble';
    const secretBubbleKey = meta.secretBubble?.displayName || 'Secret Bubble';

    const getDisplayNameFromRow = (row, fallbackId) => {
        if (!row) return `Account #${fallbackId}`;
        const fn = String(row['First Name'] || '').trim();
        const ln = String(row['Last Name'] || '').trim();
        const pn = String(row['Preferred Name'] || '').trim();
        return `${pn || fn} ${ln}`.trim() || `Account #${fallbackId}`;
    };

    for (const [accountId, acc] of accountsById.entries()) {
        const allCheckIns = checkInsByAccount.get(accountId) || [];
        const outreachList = outreachByAccount.get(accountId) || [];
        const generalActivities = generalActivitiesByAccount.get(accountId) || [];

        const verifiedRaw = normalizeVerified(acc[verifiedKey]);
        const verified = verifiedRaw === 'Known' ? 'Known' : 'Unknown';
        const funnelStage = normalizeFunnelStage(acc[funnelKey]);
        const leadStatus = normalizeLeadStatus(acc[leadKey]);
        const outreachCooldownUntil = parseFlexibleDateToISO(acc[cooldownKey]);
        const photoAlbumUrl = String(acc[photoKey] || '').trim();
        const staffNotes = String(acc[staffNotesKey] || '').trim();
        const pinnedNote = String(acc['Pinned Note'] || '').trim();
        const minor = normalizeMinorStatus(acc[minorKey]);
        const rawPoc =
            acc[pointOfContactKey] !== undefined
                ? acc[pointOfContactKey]
                : acc[pointOfContactFallbackKey];
        const pointOfContact = String(rawPoc || '').trim();

        const firstName = String(acc['First Name'] || '').trim();
        const lastName = String(acc['Last Name'] || '').trim();
        const preferredName = String(acc['Preferred Name'] || '').trim();
        const displayName = `${preferredName || firstName} ${lastName}`.trim() || `Account #${accountId}`;
        const email = String(acc['Email 1'] || '').trim();
        const phone = String(acc['SMS/MMS Number'] || acc['Phone 1 Full Number (F)'] || '').trim();
        const membershipStatus = String(acc['Account Current Membership Status'] || '').trim();

        const rawSpecialInterests = acc[specialInterestsKey];
        const specialInterests = rawSpecialInterests
            ? String(rawSpecialInterests).split(/[|;,]+/).map(s => s.trim()).filter(Boolean)
            : [];

        const rawInterests = acc[interestsKey];
        const interests = rawInterests
            ? String(rawInterests).split(/[|;,]+/).map(s => s.trim()).filter(Boolean)
            : [];
        const customInterests = String(acc[customInterestsKey] || '').trim();
        const tapCard = String(acc[tapCardKey] || '').trim();
        const rawBuddyBucks = acc[buddyBucksKey];
        let buddyBucks = null;
        if (rawBuddyBucks !== undefined && rawBuddyBucks !== null && String(rawBuddyBucks).trim() !== '') {
            const parsedBB = parseInt(String(rawBuddyBucks).replace(/[^0-9-]/g, ''), 10);
            if (!isNaN(parsedBB) && parsedBB >= 0 && parsedBB < 1000000) {
                buddyBucks = parsedBB;
            }
        }

        const parsedBuddyBubble = parseBuddyBubbleJson(acc[buddyBubbleKey]);
        const buddyBubble = {
            buddies: parsedBuddyBubble.buddies.map(b => {
                const targetRow = accountsById.get(b.accountId);
                return {
                    ...b,
                    name: targetRow ? getDisplayNameFromRow(targetRow, b.accountId) : b.name
                };
            }),
            customBubbles: parsedBuddyBubble.customBubbles.map(g => ({
                id: g.id,
                name: g.name,
                icon: g.icon || '🫧',
                memberCount: Array.isArray(g.memberAccountIds) ? g.memberAccountIds.length : 0
            }))
        };

        const parsedSecretBubble = parseSecretBubbleJson(acc[secretBubbleKey]);
        const secretBubble = parsedSecretBubble.connections.map(c => {
            const targetRow = accountsById.get(c.accountId);
            return {
                ...c,
                name: targetRow ? getDisplayNameFromRow(targetRow, c.accountId) : c.name
            };
        });

        const latestCheckIn = allCheckIns[0] || null;
        const latestOutreach = outreachList[0] || null;
        const latestGeneralActivity = generalActivities[0] || null;

        const record = {
            accountId,
            firstName,
            lastName,
            preferredName,
            name: displayName,
            email,
            phone,
            membershipStatus,
            verified,
            verifiedRaw,
            funnelStage,
            leadStatus,
            outreachCooldownUntil,
            photoAlbumUrl,
            staffNotes,
            pinnedNote,
            minor,
            pointOfContact,
            specialInterests,
            interests,
            customInterests,
            tapCard,
            buddyBucks,
            buddyBubble,
            secretBubble,
            allCheckIns,
            lastCheckInSubject: latestCheckIn?.subject || '',
            lastCheckInType: latestCheckIn?.type || null,
            lastActivityDate: latestGeneralActivity?.date || null,
            lastActivitySubject: latestGeneralActivity?.subject || '',
            recentActivities: generalActivities,
            outreachAttemptsCount: outreachList.length,
            lastOutreachDate: latestOutreach?.date || null,
            lastOutreachSubject: latestOutreach?.subject || '',
            lastOutreachNote: latestOutreach?.note || '',
            lastOutreachChannel: latestOutreach?.channel || '',
            recentOutreach: outreachList
        };

        recomputeRecord(record, todayISO);
        recordsById.set(accountId, record);
    }

    const summary = summarizeRetentionRecords(recordsById);
    const generatedAt = new Date().toISOString();

    retentionReportsCache = {
        timestamp: Date.now(),
        generatedAt,
        referenceDate: todayISO,
        fieldMeta: {
            verified: meta.verified ? { id: meta.verified.id, name: meta.verified.name, options: meta.verified.options } : null,
            funnelStage: meta.funnelStage ? { id: meta.funnelStage.id, name: meta.funnelStage.name, options: meta.funnelStage.options } : null,
            leadStatus: meta.leadStatus ? { id: meta.leadStatus.id, name: meta.leadStatus.name, options: meta.leadStatus.options } : null,
            outreachCooldownUntil: meta.outreachCooldownUntil ? { id: meta.outreachCooldownUntil.id, name: meta.outreachCooldownUntil.name } : null,
            photoAlbumUrl: meta.photoAlbumUrl ? { id: meta.photoAlbumUrl.id, name: meta.photoAlbumUrl.name } : null,
            staffNotes: meta.staffNotes ? { id: meta.staffNotes.id, name: meta.staffNotes.name } : null,
            minor: meta.minor ? { id: meta.minor.id, name: meta.minor.name, options: meta.minor.options } : null,
            pointOfContact: meta.pointOfContact ? { id: meta.pointOfContact.id, name: meta.pointOfContact.name, options: meta.pointOfContact.options } : null,
            specialInterests: meta.specialInterests ? { id: meta.specialInterests.id, name: meta.specialInterests.name, options: meta.specialInterests.options } : null,
            interests: meta.interests ? { id: meta.interests.id, name: meta.interests.name, options: meta.interests.options } : null,
            customInterests: meta.customInterests ? { id: meta.customInterests.id, name: meta.customInterests.name } : null,
            tapCard: meta.tapCard ? { id: meta.tapCard.id, name: meta.tapCard.name } : null,
            buddyBubble: meta.buddyBubble ? { id: meta.buddyBubble.id, name: meta.buddyBubble.name } : null,
            secretBubble: meta.secretBubble ? { id: meta.secretBubble.id, name: meta.secretBubble.name } : null
        },
        missingFields: meta.missingFields || [],
        recordsById,
        summary
    };

    const elapsedMs = Date.now() - startTime;
    console.log(
        `✅ [Retention API] Built retention report in ${elapsedMs}ms: ` +
        `${totalCheckInsMatched} check-ins, ${totalOutreachMatched} outreach logs, ${totalGeneralMatched} staff activities, ${accountRows.length} accounts -> ` +
        `Hot=${summary.counts.hot}, LMBNT=${summary.counts.lmbnt}, LQBNT=${summary.counts.lqbnt}, ` +
        `ATBNTY=${summary.counts.atbnty}, Snoozed=${summary.counts.snoozed}, Nope=${summary.counts.nope}, Active=${summary.counts.active}`
    );

    // Non-blocking: reconcile Funnel Stage snapshot to log any direct-in-Neon CRM edits
    reconcileFunnelStageSnapshot(recordsById, todayISO).catch((err) => {
        console.warn('⚠️ [Highlights API] Funnel stage snapshot diff error:', err.message);
    });

    return retentionReportsCache;
}

app.get('/api/retention-reports/fields', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        const forceRefresh = req.query.refresh === 'true';
        const meta = await getRetentionFieldMeta(forceRefresh);
        res.json({
            success: true,
            missingFields: meta.missingFields || [],
            fields: {
                verified: meta.verified,
                funnelStage: meta.funnelStage,
                leadStatus: meta.leadStatus,
                outreachCooldownUntil: meta.outreachCooldownUntil,
                photoAlbumUrl: meta.photoAlbumUrl,
                staffNotes: meta.staffNotes,
                minor: meta.minor,
                pointOfContact: meta.pointOfContact,
                specialInterests: meta.specialInterests,
                interests: meta.interests,
                customInterests: meta.customInterests,
                tapCard: meta.tapCard,
                buddyBubble: meta.buddyBubble,
                secretBubble: meta.secretBubble
            }
        });
    } catch (err) {
        console.error('❌ [Retention API] Field discovery error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/retention-reports', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const forceRefresh = req.query.refresh === 'true';
        const includeAll = req.query.includeAll === 'true' || req.query.includeActive === 'true';
        const now = Date.now();
        const cacheFresh =
            !forceRefresh &&
            retentionReportsCache.timestamp > 0 &&
            (now - retentionReportsCache.timestamp < RETENTION_REPORTS_CACHE_TTL_MS);

        let data;
        let cached = false;

        if (cacheFresh) {
            data = retentionReportsCache;
            cached = true;
        } else {
            if (!retentionBuildInFlight) {
                retentionBuildInFlight = buildRetentionReportsCache(forceRefresh)
                    .finally(() => {
                        retentionBuildInFlight = null;
                    });
            }
            data = await retentionBuildInFlight;
            cached = false;
        }

        const participants = [];
        for (const rec of data.recordsById.values()) {
            if (!includeAll && (rec.bucket === 'active' || rec.bucket === 'snoozed' || rec.bucket === 'nope')) continue;
            participants.push(toClientParticipant(rec));
        }

        const sorted = sortRetentionParticipants(participants);

        res.json({
            success: true,
            cached,
            generatedAt: data.generatedAt,
            referenceDate: data.referenceDate,
            fieldMeta: data.fieldMeta,
            missingFields: data.missingFields,
            summary: data.summary,
            participants: sorted
        });
    } catch (err) {
        console.error('❌ [Retention API] GET /api/retention-reports error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/retention-reports/update', async (req, res) => {
    try {
        const {
            accountId,
            verified,
            funnelStage,
            leadStatus,
            cooldownDays,
            clearCooldown,
            photoAlbumUrl,
            staffNotes,
            minor,
            pointOfContact,
            specialInterests,
            logOutreach,
            outreachChannel,
            outreachNote,
            outcomeLabel,
            staffName,
            staffSystemUserId,
            reportSource
        } = req.body || {};

        const cleanAccountId = String(accountId || '').trim();
        if (!cleanAccountId) {
            return res.status(400).json({ success: false, error: 'accountId is required.' });
        }

        const meta = await getRetentionFieldMeta(false);
        const todayISO = getLocalDateString();
        const apiBase = getNeonApiUrl();
        const accountCustomFields = [];
        const updatedFields = {};

        const buildOptionFieldPatch = (fieldDef, rawValue, fieldLabel) => {
            if (!fieldDef) {
                throw new Error(`Custom field "${fieldLabel}" was not found in Neon One.`);
            }
            const cleanVal = String(rawValue ?? '').trim();
            if (!cleanVal) {
                return { id: String(fieldDef.id), optionValues: [] };
            }
            const matchedOpt = fieldDef.optionsByName[cleanVal.toLowerCase()];
            if (!matchedOpt) {
                throw new Error(`Invalid option "${cleanVal}" for Neon custom field "${fieldLabel}".`);
            }
            return {
                id: String(fieldDef.id),
                optionValues: [{ id: String(matchedOpt.id), name: matchedOpt.name }]
            };
        };

        // 1. Verified
        if (verified !== undefined) {
            const normVerified = verified === '' || verified === null ? '' : normalizeVerified(verified);
            accountCustomFields.push(buildOptionFieldPatch(meta.verified, normVerified, 'Verified'));
            updatedFields.verified = normVerified || 'Unknown';
            updatedFields.verifiedRaw = normVerified;
        }

        // 2. Funnel Stage
        if (funnelStage !== undefined) {
            const normFunnel = funnelStage === '' || funnelStage === null ? '' : normalizeFunnelStage(funnelStage);
            accountCustomFields.push(buildOptionFieldPatch(meta.funnelStage, normFunnel, 'Funnel Stage'));
            updatedFields.funnelStage = normFunnel;
        }

        // 3. Lead Status & Outreach Cooldown Until
        let computedCooldownISO = undefined;
        if (leadStatus !== undefined) {
            const normLead = leadStatus === '' || leadStatus === null ? '' : normalizeLeadStatus(leadStatus);
            accountCustomFields.push(buildOptionFieldPatch(meta.leadStatus, normLead, 'Lead Status'));
            updatedFields.leadStatus = normLead;

            if (normLead === 'Cold') {
                const cachedRec = retentionReportsCache.recordsById.get(cleanAccountId);
                const parsedDays = Number(cooldownDays);
                const effectiveDays =
                    !isNaN(parsedDays) && parsedDays > 0
                        ? Math.round(parsedDays)
                        : getRecommendedCooldownDays(reportSource || cachedRec?.bucket || cachedRec?.rollingBucket || 'lmbnt');
                computedCooldownISO = addDaysToISO(todayISO, effectiveDays);
            } else if (normLead === 'Hot' || normLead === '') {
                if (clearCooldown !== false) {
                    computedCooldownISO = '';
                }
            }
        }

        if (clearCooldown === true && computedCooldownISO === undefined) {
            computedCooldownISO = '';
        } else if (cooldownDays !== undefined && Number(cooldownDays) > 0 && computedCooldownISO === undefined) {
            computedCooldownISO = addDaysToISO(todayISO, Math.round(Number(cooldownDays)));
        }

        if (computedCooldownISO !== undefined) {
            if (!meta.outreachCooldownUntil) {
                throw new Error('Custom field "Outreach Cooldown Until" was not found in Neon One.');
            }
            const neonDateValue = computedCooldownISO ? formatISOToNeonDate(computedCooldownISO) : '';
            accountCustomFields.push({
                id: String(meta.outreachCooldownUntil.id),
                value: neonDateValue
            });
            updatedFields.outreachCooldownUntil = computedCooldownISO || null;
        }

        // 4. Photo Album URL
        if (photoAlbumUrl !== undefined) {
            if (!meta.photoAlbumUrl) {
                throw new Error('Custom field "Photo Album URL" was not found in Neon One.');
            }
            const cleanUrl = String(photoAlbumUrl || '').trim();
            accountCustomFields.push({
                id: String(meta.photoAlbumUrl.id),
                value: cleanUrl
            });
            updatedFields.photoAlbumUrl = cleanUrl;
        }

        // 5. Staff Notes (Multi-Line Text custom field)
        if (staffNotes !== undefined) {
            if (!meta.staffNotes) {
                throw new Error('Custom field "Staff Notes" was not found in Neon One.');
            }
            const cleanNotes = String(staffNotes || '').trim();
            accountCustomFields.push({
                id: String(meta.staffNotes.id),
                value: cleanNotes
            });
            updatedFields.staffNotes = cleanNotes;
        }

        // 6. Minor (Dropdown custom field: Yes / No / Unknown)
        if (minor !== undefined) {
            const normMinor = minor === '' || minor === null ? '' : normalizeMinorStatus(minor);
            accountCustomFields.push(buildOptionFieldPatch(meta.minor, normMinor, 'Minor'));
            updatedFields.minor = normMinor;
        }

        // 6b. Point of Contact (Radio custom field for assigned staff member)
        if (pointOfContact !== undefined) {
            const cleanPoc = pointOfContact === '' || pointOfContact === null ? '' : String(pointOfContact).trim();
            let pocMeta = meta.pointOfContact;
            if (!pocMeta || (cleanPoc && !pocMeta.optionsByName[cleanPoc.toLowerCase()])) {
                const refreshed = await getRetentionFieldMeta(true);
                pocMeta = refreshed.pointOfContact;
            }
            const patch = buildOptionFieldPatch(pocMeta, cleanPoc, 'Point of Contact');
            accountCustomFields.push(patch);
            updatedFields.pointOfContact = patch.optionValues?.[0]?.name || '';
        }

        // 7. Special Interests (Multi-Select Checkbox custom field)
        if (updatedFields.funnelStage === 'Special Interests') {
            const cachedRec = retentionReportsCache.recordsById.get(cleanAccountId);
            const incomingList = Array.isArray(specialInterests)
                ? specialInterests.map(s => String(s || '').trim()).filter(Boolean)
                : null;
            const existingList = cachedRec?.specialInterests || [];
            if ((incomingList && incomingList.length === 0) || (!incomingList && existingList.length === 0)) {
                return res.status(400).json({
                    success: false,
                    error: 'At least one Special Interest must be selected when setting Funnel Stage to "Special Interests".'
                });
            }
        }

        if (specialInterests !== undefined) {
            let siMeta = meta.specialInterests;
            if (!siMeta) {
                const refreshed = await getRetentionFieldMeta(true);
                siMeta = refreshed.specialInterests;
            }
            if (!siMeta) {
                throw new Error('Custom field "Special Interests" was not found in Neon One.');
            }
            const cleanNames = Array.isArray(specialInterests)
                ? [...new Set(specialInterests.map(s => String(s || '').trim()).filter(Boolean))]
                : [];

            // Resolve option IDs; refresh field meta once if any newly-created option is missing from cache
            let matchedOptions = [];
            let missingOptNames = [];
            for (const name of cleanNames) {
                const opt = siMeta.optionsByName[name.toLowerCase()];
                if (opt) matchedOptions.push({ id: String(opt.id), name: opt.name });
                else missingOptNames.push(name);
            }
            if (missingOptNames.length > 0) {
                const refreshed = await getRetentionFieldMeta(true);
                siMeta = refreshed.specialInterests;
                matchedOptions = [];
                missingOptNames = [];
                for (const name of cleanNames) {
                    const opt = siMeta?.optionsByName?.[name.toLowerCase()];
                    if (opt) matchedOptions.push({ id: String(opt.id), name: opt.name });
                    else missingOptNames.push(name);
                }
            }
            if (missingOptNames.length > 0) {
                throw new Error(`Unknown Special Interest option(s): ${missingOptNames.join(', ')}`);
            }

            accountCustomFields.push({
                id: String(siMeta.id),
                optionValues: matchedOptions
            });
            updatedFields.specialInterests = matchedOptions.map(o => o.name);
        }

        // Patch Neon Account Custom Fields
        if (accountCustomFields.length > 0) {
            const patchRes = await neonFetchWithRetry(`${apiBase}/accounts/${cleanAccountId}`, {
                method: 'PATCH',
                body: JSON.stringify({
                    individualAccount: {
                        accountCustomFields
                    }
                })
            });

            if (!patchRes.ok) {
                const errText = await patchRes.text();
                throw new Error(`Failed to update Neon account #${cleanAccountId}: HTTP ${patchRes.status} - ${errText}`);
            }
        }

        // Optionally log Retention Outreach Activity in Neon One
        let activityId = null;
        let createdOutreachRecord = null;
        if (logOutreach) {
            const sourceMap = {
                hot: 'Hot Leads',
                new: 'New',
                lmbnt: 'Month',
                lqbnt: 'Quarter',
                atbnty: 'Year',
                outreach_interests: 'Event Outreach (Interests)',
                outreach_events: 'Event Outreach (Events)',
                outreach_combined: 'Event Outreach (Interests & Events)',
                outreach_clubs: 'Club Outreach',
                snoozed: 'Snoozed Follow-Up',
                nope: 'Nope'
            };
            const sourceLabel = sourceMap[String(reportSource || '').toLowerCase()] || 'Member Retention';

            let outcomeTag = outcomeLabel ? String(outcomeLabel).trim() : 'Attempt Logged';
            if (!outcomeLabel) {
                if (updatedFields.funnelStage === 'Nope') outcomeTag = 'Marked Nope';
                else if (updatedFields.leadStatus === 'Hot') outcomeTag = 'Marked Hot';
                else if (updatedFields.leadStatus === 'Cold') outcomeTag = 'Marked Cold';
            }

            const channelLower = String(outreachChannel || 'text').trim().toLowerCase();
            const methodIdMap = {
                text: '12',
                sms: '12',
                call: '3',
                phone: '3',
                email: '4',
                in_person: '9',
                other: '11'
            };
            const channelLabelMap = {
                text: 'Text (Google Voice)',
                sms: 'Text (Google Voice)',
                call: 'Phone Call (Google Voice)',
                phone: 'Phone Call (Google Voice)',
                email: 'Email',
                in_person: 'In Person',
                other: 'Other'
            };

            const subject = `Retention Outreach: ${sourceLabel} (${outcomeTag})`;
            const noteParts = [
                `Queue: ${sourceLabel}`,
                `Channel: ${channelLabelMap[channelLower] || outreachChannel || 'Text'}`,
                `Outcome: ${outcomeTag}`
            ];
            if (updatedFields.outreachCooldownUntil) {
                noteParts.push(`Cooldown Until: ${formatISOToMMDDYY(updatedFields.outreachCooldownUntil)}`);
            }
            if (staffName) {
                noteParts.push(`Staff: ${String(staffName).trim()}`);
            }
            if (outreachNote && String(outreachNote).trim()) {
                noteParts.push(`Notes: ${String(outreachNote).trim()}`);
            }
            const fullNote = noteParts.join(' | ');

            const activityPayload = {
                subject,
                status: { id: '4' }, // Completed
                priority: 'Normal',
                solicitationMethod: { id: methodIdMap[channelLower] || '12' },
                activityDates: {
                    startDate: todayISO,
                    timeZone: { id: '82' }
                },
                clientAccount: [{ accountId: cleanAccountId }],
                note: fullNote
            };

            if (staffSystemUserId) {
                activityPayload.systemUserId = [String(staffSystemUserId)];
            }

            let actRes = await neonFetchWithRetry(`${apiBase}/activities`, {
                method: 'POST',
                body: JSON.stringify(activityPayload)
            });

            // Fallback: if Neon rejects solicitationMethod or systemUserId on POST /v2/activities, retry with core fields
            if (!actRes.ok && actRes.status === 400) {
                const fallbackPayload = {
                    subject,
                    status: { id: '4' },
                    priority: 'Normal',
                    activityDates: {
                        startDate: todayISO,
                        timeZone: { id: '82' }
                    },
                    clientAccount: [{ accountId: cleanAccountId }],
                    note: fullNote
                };
                if (staffSystemUserId) {
                    fallbackPayload.systemUserId = [String(staffSystemUserId)];
                }
                actRes = await neonFetchWithRetry(`${apiBase}/activities`, {
                    method: 'POST',
                    body: JSON.stringify(fallbackPayload)
                });
            }

            if (!actRes.ok) {
                const errText = await actRes.text();
                console.warn(`⚠️ [Retention API] Account patched, but outreach activity log failed: HTTP ${actRes.status} - ${errText}`);
            } else {
                const actData = await actRes.json().catch(() => ({}));
                activityId = String(actData.id || '');
                createdOutreachRecord = {
                    activityId,
                    date: todayISO,
                    dateFormatted: formatISOToMMDDYY(todayISO),
                    subject,
                    note: fullNote,
                    channel: channelLabelMap[channelLower] || 'Text',
                    staffName: String(staffName || '').trim()
                };
            }
        }

        // Immediately update in-memory cache so UI stays in sync without a full reload
        let updatedParticipant = null;
        let updatedSummary = retentionReportsCache.summary;
        const cachedRec = retentionReportsCache.recordsById.get(cleanAccountId);
        const prevFunnelStage = cachedRec ? (cachedRec.funnelStage || '') : undefined;
        if (cachedRec) {
            if (updatedFields.verified !== undefined) {
                cachedRec.verified = updatedFields.verified;
                cachedRec.verifiedRaw = updatedFields.verifiedRaw;
            }
            if (updatedFields.funnelStage !== undefined) {
                cachedRec.funnelStage = updatedFields.funnelStage;
            }
            if (updatedFields.leadStatus !== undefined) {
                cachedRec.leadStatus = updatedFields.leadStatus;
            }
            if (updatedFields.outreachCooldownUntil !== undefined) {
                cachedRec.outreachCooldownUntil = updatedFields.outreachCooldownUntil;
            }
            if (updatedFields.photoAlbumUrl !== undefined) {
                cachedRec.photoAlbumUrl = updatedFields.photoAlbumUrl;
            }
            if (updatedFields.staffNotes !== undefined) {
                cachedRec.staffNotes = updatedFields.staffNotes;
            }
            if (updatedFields.minor !== undefined) {
                cachedRec.minor = updatedFields.minor;
            }
            if (updatedFields.pointOfContact !== undefined) {
                cachedRec.pointOfContact = updatedFields.pointOfContact;
            }
            if (updatedFields.specialInterests !== undefined) {
                cachedRec.specialInterests = updatedFields.specialInterests;
            }
            if (createdOutreachRecord) {
                cachedRec.outreachAttemptsCount = (cachedRec.outreachAttemptsCount || 0) + 1;
                cachedRec.lastOutreachDate = createdOutreachRecord.date;
                cachedRec.lastOutreachSubject = createdOutreachRecord.subject;
                cachedRec.lastOutreachNote = createdOutreachRecord.note;
                cachedRec.lastOutreachChannel = createdOutreachRecord.channel;
                cachedRec.recentOutreach = [createdOutreachRecord, ...(cachedRec.recentOutreach || [])];
            }

            recomputeRecord(cachedRec, todayISO);
            updatedSummary = summarizeRetentionRecords(retentionReportsCache.recordsById);
            retentionReportsCache.summary = updatedSummary;
            updatedParticipant = toClientParticipant(cachedRec);
        }

        if (
            updatedFields.funnelStage !== undefined &&
            prevFunnelStage !== undefined &&
            updatedFields.funnelStage !== prevFunnelStage
        ) {
            logFunnelStageChangeActivity({
                accountId: cleanAccountId,
                memberName: cachedRec?.name || '',
                fromStage: prevFunnelStage,
                toStage: updatedFields.funnelStage,
                staffName: String(staffName || '').trim(),
                staffUserId: staffUserId ? String(staffUserId).trim() : '',
                source: String(reportSource || 'Staff Portal').trim()
            }).catch((err) => {
                console.warn(`⚠️ [Highlights API] Failed logging funnel change for #${cleanAccountId}:`, err.message);
            });
        }

        console.log(
            `✅ [Retention API] Updated account #${cleanAccountId} (${Object.keys(updatedFields).join(', ') || 'outreach-only'})` +
            `${activityId ? ` + Activity #${activityId}` : ''}`
        );

        res.json({
            success: true,
            accountId: cleanAccountId,
            updatedFields,
            outreachCooldownUntil: updatedFields.outreachCooldownUntil ?? null,
            activityId,
            participant: updatedParticipant,
            summary: updatedSummary
        });
    } catch (err) {
        console.error('❌ [Retention API] POST /api/retention-reports/update error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// Bulk-update one or more fields across multiple accounts (paced to stay safely within Neon API limits)
app.post('/api/retention-reports/bulk-update', async (req, res) => {
    try {
        const {
            accountIds,
            verified,
            funnelStage,
            minor,
            pointOfContact,
            leadStatus,
            cooldownDays,
            clearCooldown,
            specialInterests,
            specialInterestsAction = 'add', // 'add' | 'remove' | 'replace'
            appendStaffNote,
            staffName = 'Staff',
            staffSystemUserId
        } = req.body || {};

        const cleanIds = Array.isArray(accountIds)
            ? [...new Set(accountIds.map(id => String(id || '').trim()).filter(Boolean))]
            : [];

        if (cleanIds.length === 0) {
            return res.status(400).json({ success: false, error: 'At least one accountId is required.' });
        }
        if (cleanIds.length > 200) {
            return res.status(400).json({ success: false, error: 'Bulk update is limited to 200 accounts at a time.' });
        }

        let meta = await getRetentionFieldMeta(false);
        const todayISO = getLocalDateString();
        const apiBase = getNeonApiUrl();

        const buildOptionFieldPatch = (fieldDef, rawValue, fieldLabel) => {
            if (!fieldDef) {
                throw new Error(`Custom field "${fieldLabel}" was not found in Neon One.`);
            }
            const cleanVal = String(rawValue ?? '').trim();
            if (!cleanVal) {
                return { id: String(fieldDef.id), optionValues: [] };
            }
            const matchedOpt = fieldDef.optionsByName[cleanVal.toLowerCase()];
            if (!matchedOpt) {
                throw new Error(`Invalid option "${cleanVal}" for Neon custom field "${fieldLabel}".`);
            }
            return {
                id: String(fieldDef.id),
                optionValues: [{ id: String(matchedOpt.id), name: matchedOpt.name }]
            };
        };

        // Pre-validate Special Interests options once (refresh meta if a newly-added option isn't cached yet)
        const hasSpecialInterestsChange = Array.isArray(specialInterests) && (
            specialInterestsAction === 'replace' || specialInterests.length > 0
        );
        let siMeta = meta.specialInterests;
        let requestedSpecialOptions = [];

        if (hasSpecialInterestsChange) {
            if (!siMeta) {
                meta = await getRetentionFieldMeta(true);
                siMeta = meta.specialInterests;
            }
            if (!siMeta) {
                return res.status(404).json({ success: false, error: 'Custom field "Special Interests" was not found in Neon One.' });
            }
            const cleanNames = [...new Set(specialInterests.map(s => String(s || '').trim()).filter(Boolean))];
            let missing = [];
            for (const name of cleanNames) {
                const opt = siMeta.optionsByName[name.toLowerCase()];
                if (opt) requestedSpecialOptions.push({ id: String(opt.id), name: opt.name });
                else missing.push(name);
            }
            if (missing.length > 0) {
                meta = await getRetentionFieldMeta(true);
                siMeta = meta.specialInterests;
                requestedSpecialOptions = [];
                missing = [];
                for (const name of cleanNames) {
                    const opt = siMeta?.optionsByName?.[name.toLowerCase()];
                    if (opt) requestedSpecialOptions.push({ id: String(opt.id), name: opt.name });
                    else missing.push(name);
                }
            }
            if (missing.length > 0) {
                return res.status(400).json({ success: false, error: `Unknown Special Interest option(s): ${missing.join(', ')}` });
            }
        }

        // Validate mandatory Special Interest when bulk-setting Funnel Stage to "Special Interests"
        const normFunnelGlobal =
            funnelStage !== undefined
                ? (funnelStage === '' || funnelStage === null ? '' : normalizeFunnelStage(funnelStage))
                : undefined;

        if (normFunnelGlobal === 'Special Interests' && (!hasSpecialInterestsChange || requestedSpecialOptions.length === 0)) {
            return res.status(400).json({
                success: false,
                error: 'Please pick at least one Special Interest when bulk-setting Funnel Stage to "Special Interests".'
            });
        }

        const cleanAppendNote = appendStaffNote !== undefined ? String(appendStaffNote || '').trim() : '';
        if (cleanAppendNote && !meta.staffNotes) {
            return res.status(404).json({ success: false, error: 'Custom field "Staff Notes" was not found in Neon One.' });
        }

        // Pre-validate Point of Contact option once if included in bulk update
        let pocPatchGlobal = null;
        let pocCanonicalValue = undefined;
        if (pointOfContact !== undefined) {
            const cleanPoc = pointOfContact === '' || pointOfContact === null ? '' : String(pointOfContact).trim();
            let pocMeta = meta.pointOfContact;
            if (!pocMeta || (cleanPoc && !pocMeta.optionsByName[cleanPoc.toLowerCase()])) {
                meta = await getRetentionFieldMeta(true);
                pocMeta = meta.pointOfContact;
            }
            pocPatchGlobal = buildOptionFieldPatch(pocMeta, cleanPoc, 'Point of Contact');
            pocCanonicalValue = pocPatchGlobal.optionValues?.[0]?.name || '';
        }

        const updatedParticipants = [];
        const errors = [];

        const processSingleAccount = async (cleanAccountId) => {
            const cachedRec = retentionReportsCache.recordsById.get(cleanAccountId);
            const accountCustomFields = [];
            const updatedFields = {};

            // 1. Verified
            if (verified !== undefined) {
                const normVerified = verified === '' || verified === null ? '' : normalizeVerified(verified);
                accountCustomFields.push(buildOptionFieldPatch(meta.verified, normVerified, 'Verified'));
                updatedFields.verified = normVerified || 'Unknown';
                updatedFields.verifiedRaw = normVerified;
            }

            // 2. Funnel Stage
            if (normFunnelGlobal !== undefined) {
                accountCustomFields.push(buildOptionFieldPatch(meta.funnelStage, normFunnelGlobal, 'Funnel Stage'));
                updatedFields.funnelStage = normFunnelGlobal;
            }

            // 3. Minor
            if (minor !== undefined) {
                const normMinor = minor === '' || minor === null ? '' : normalizeMinorStatus(minor);
                accountCustomFields.push(buildOptionFieldPatch(meta.minor, normMinor, 'Minor'));
                updatedFields.minor = normMinor;
            }

            // 3b. Point of Contact
            if (pocPatchGlobal !== null) {
                accountCustomFields.push(pocPatchGlobal);
                updatedFields.pointOfContact = pocCanonicalValue;
            }

            // 4. Lead Status & Cooldown
            let computedCooldownISO = undefined;
            if (leadStatus !== undefined) {
                const normLead = leadStatus === '' || leadStatus === null ? '' : normalizeLeadStatus(leadStatus);
                accountCustomFields.push(buildOptionFieldPatch(meta.leadStatus, normLead, 'Lead Status'));
                updatedFields.leadStatus = normLead;

                if (normLead === 'Cold') {
                    const parsedDays = Number(cooldownDays);
                    const effectiveDays = !isNaN(parsedDays) && parsedDays > 0 ? Math.round(parsedDays) : 30;
                    computedCooldownISO = addDaysToISO(todayISO, effectiveDays);
                } else if (normLead === 'Hot' || normLead === '') {
                    if (clearCooldown !== false) computedCooldownISO = '';
                }
            }
            if (clearCooldown === true && computedCooldownISO === undefined) {
                computedCooldownISO = '';
            }
            if (computedCooldownISO !== undefined) {
                if (!meta.outreachCooldownUntil) {
                    throw new Error('Custom field "Outreach Cooldown Until" was not found in Neon One.');
                }
                accountCustomFields.push({
                    id: String(meta.outreachCooldownUntil.id),
                    value: computedCooldownISO ? formatISOToNeonDate(computedCooldownISO) : ''
                });
                updatedFields.outreachCooldownUntil = computedCooldownISO || null;
            }

            // 5. Special Interests (add / remove / replace preserving each person's existing tags!)
            if (hasSpecialInterestsChange) {
                let existingNames = [];
                if (cachedRec) {
                    existingNames = [...(cachedRec.specialInterests || [])];
                } else {
                    const { customFields } = await fetchNeonAccountForBubble(cleanAccountId);
                    const rawField = (customFields || []).find(
                        f => String(f.id || '') === String(siMeta.id)
                    );
                    if (rawField && Array.isArray(rawField.optionValues)) {
                        existingNames = rawField.optionValues.map(o => String(o.name || '').trim()).filter(Boolean);
                    }
                }

                let finalNames = [];
                const reqLowerSet = new Set(requestedSpecialOptions.map(o => o.name.toLowerCase()));
                if (specialInterestsAction === 'replace') {
                    finalNames = requestedSpecialOptions.map(o => o.name);
                } else if (specialInterestsAction === 'remove') {
                    finalNames = existingNames.filter(n => !reqLowerSet.has(n.toLowerCase()));
                } else {
                    // Default: 'add' — preserve existing + append missing requested options
                    const seen = new Set();
                    for (const name of [...existingNames, ...requestedSpecialOptions.map(o => o.name)]) {
                        const key = name.toLowerCase();
                        if (seen.has(key)) continue;
                        seen.add(key);
                        finalNames.push(name);
                    }
                }

                const effectiveFunnel = normFunnelGlobal !== undefined ? normFunnelGlobal : (cachedRec?.funnelStage || '');
                if (effectiveFunnel === 'Special Interests' && finalNames.length === 0) {
                    throw new Error('Cannot remove all Special Interests while Funnel Stage is "Special Interests".');
                }

                const resolvedOpts = finalNames
                    .map(n => siMeta.optionsByName[n.toLowerCase()])
                    .filter(Boolean)
                    .map(o => ({ id: String(o.id), name: o.name }));

                accountCustomFields.push({
                    id: String(siMeta.id),
                    optionValues: resolvedOpts
                });
                updatedFields.specialInterests = resolvedOpts.map(o => o.name);
            }

            // 6. Append Staff Note (never overwrites existing notes)
            if (cleanAppendNote) {
                let existingNotes = '';
                if (cachedRec) {
                    existingNotes = String(cachedRec.staffNotes || '').trim();
                } else {
                    const { customFields } = await fetchNeonAccountForBubble(cleanAccountId);
                    existingNotes = extractCustomFieldValue(customFields, meta.staffNotes.id, meta.staffNotes.name).trim();
                }
                const stampedLine = `[${formatISOToMMDDYY(todayISO)}${staffName ? ` · ${String(staffName).trim()}` : ''}] ${cleanAppendNote}`;
                const combinedNotes = existingNotes ? `${existingNotes}\n${stampedLine}` : stampedLine;
                accountCustomFields.push({
                    id: String(meta.staffNotes.id),
                    value: combinedNotes
                });
                updatedFields.staffNotes = combinedNotes;
            }

            if (accountCustomFields.length === 0) {
                throw new Error('No fields specified to update.');
            }

            const patchRes = await neonFetchWithRetry(`${apiBase}/accounts/${encodeURIComponent(cleanAccountId)}`, {
                method: 'PATCH',
                body: JSON.stringify({
                    individualAccount: {
                        accountCustomFields
                    }
                })
            });
            if (!patchRes.ok) {
                const errText = await patchRes.text();
                throw new Error(`HTTP ${patchRes.status} - ${errText}`);
            }

            // Log Neon Activity if bulk-marking Nope / Hot / Cold
            let createdOutreachRecord = null;
            const shouldLogOutcome =
                updatedFields.funnelStage === 'Nope' ||
                updatedFields.leadStatus === 'Hot' ||
                updatedFields.leadStatus === 'Cold';

            if (shouldLogOutcome) {
                const outcomeTag =
                    updatedFields.funnelStage === 'Nope'
                        ? 'Bulk Marked Nope'
                        : updatedFields.leadStatus === 'Hot'
                        ? 'Bulk Marked Hot'
                        : `Bulk Marked Cold (${cooldownDays || 30}d)`;
                const subject = `Retention Outreach: Bulk Update (${outcomeTag})`;
                const fullNote = [
                    `Outcome: ${outcomeTag}`,
                    updatedFields.outreachCooldownUntil
                        ? `Cooldown Until: ${formatISOToMMDDYY(updatedFields.outreachCooldownUntil)}`
                        : '',
                    staffName ? `Staff: ${String(staffName).trim()}` : ''
                ]
                    .filter(Boolean)
                    .join(' | ');

                const actPayload = {
                    subject,
                    status: { id: '4' },
                    priority: 'Normal',
                    activityDates: { startDate: todayISO, timeZone: { id: '82' } },
                    clientAccount: [{ accountId: cleanAccountId }],
                    note: fullNote
                };
                if (staffSystemUserId) actPayload.systemUserId = [String(staffSystemUserId)];

                const actRes = await neonFetchWithRetry(`${apiBase}/activities`, {
                    method: 'POST',
                    body: JSON.stringify(actPayload)
                });
                if (actRes.ok) {
                    const actData = await actRes.json().catch(() => ({}));
                    createdOutreachRecord = {
                        activityId: String(actData.id || ''),
                        date: todayISO,
                        dateFormatted: formatISOToMMDDYY(todayISO),
                        subject,
                        note: fullNote,
                        channel: 'Other',
                        staffName: String(staffName || '').trim()
                    };
                }
            }

            if (cachedRec) {
                const prevBulkFunnel = cachedRec.funnelStage || '';
                if (updatedFields.verified !== undefined) {
                    cachedRec.verified = updatedFields.verified;
                    cachedRec.verifiedRaw = updatedFields.verifiedRaw;
                }
                if (updatedFields.funnelStage !== undefined) {
                    cachedRec.funnelStage = updatedFields.funnelStage;
                    if (updatedFields.funnelStage !== prevBulkFunnel) {
                        logFunnelStageChangeActivity({
                            accountId: cleanId,
                            memberName: cachedRec.name || '',
                            fromStage: prevBulkFunnel,
                            toStage: updatedFields.funnelStage,
                            staffName: String(staffName || '').trim(),
                            staffUserId: staffUserId ? String(staffUserId).trim() : '',
                            source: 'Bulk Edit'
                        }).catch((err) => {
                            console.warn(`⚠️ [Highlights API] Failed logging bulk funnel change for #${cleanId}:`, err.message);
                        });
                    }
                }
                if (updatedFields.minor !== undefined) cachedRec.minor = updatedFields.minor;
                if (updatedFields.pointOfContact !== undefined) {
                    cachedRec.pointOfContact = updatedFields.pointOfContact;
                }
                if (updatedFields.leadStatus !== undefined) cachedRec.leadStatus = updatedFields.leadStatus;
                if (updatedFields.outreachCooldownUntil !== undefined) {
                    cachedRec.outreachCooldownUntil = updatedFields.outreachCooldownUntil;
                }
                if (updatedFields.specialInterests !== undefined) {
                    cachedRec.specialInterests = updatedFields.specialInterests;
                }
                if (updatedFields.staffNotes !== undefined) {
                    cachedRec.staffNotes = updatedFields.staffNotes;
                }
                if (createdOutreachRecord) {
                    cachedRec.outreachAttemptsCount = (cachedRec.outreachAttemptsCount || 0) + 1;
                    cachedRec.lastOutreachDate = createdOutreachRecord.date;
                    cachedRec.lastOutreachSubject = createdOutreachRecord.subject;
                    cachedRec.lastOutreachNote = createdOutreachRecord.note;
                    cachedRec.lastOutreachChannel = createdOutreachRecord.channel;
                    cachedRec.recentOutreach = [createdOutreachRecord, ...(cachedRec.recentOutreach || [])];
                }
                recomputeRecord(cachedRec, todayISO);
                updatedParticipants.push(toClientParticipant(cachedRec));
            }
        };

        // Process in paced batches of 2 so Neon One's 5-concurrent limit is never exceeded
        const BATCH_SIZE = 2;
        for (let i = 0; i < cleanIds.length; i += BATCH_SIZE) {
            if (i > 0) await sleep(180);
            const batch = cleanIds.slice(i, i + BATCH_SIZE);
            await Promise.all(
                batch.map(async (id) => {
                    try {
                        await processSingleAccount(id);
                    } catch (err) {
                        errors.push({ accountId: id, error: err.message });
                    }
                })
            );
        }

        const updatedSummary = summarizeRetentionRecords(retentionReportsCache.recordsById);
        retentionReportsCache.summary = updatedSummary;

        console.log(
            `✅ [Retention Bulk API] Updated ${cleanIds.length - errors.length}/${cleanIds.length} accounts by ${staffName}` +
            (errors.length > 0 ? ` (${errors.length} failed)` : '')
        );

        res.json({
            success: errors.length < cleanIds.length,
            totalRequested: cleanIds.length,
            updatedCount: cleanIds.length - errors.length,
            failedCount: errors.length,
            errors,
            participants: updatedParticipants,
            summary: updatedSummary
        });
    } catch (err) {
        console.error('❌ [Retention Bulk API] POST /api/retention-reports/bulk-update error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// Add a new option to Neon One's "Special Interests" custom field via PUT /v2/customFields/{id}
app.post('/api/retention-reports/special-interests/options', async (req, res) => {
    try {
        const cleanName = String(req.body?.name || '').trim();
        if (!cleanName) {
            return res.status(400).json({ success: false, error: 'Interest name is required.' });
        }
        if (cleanName.length > 80) {
            return res.status(400).json({ success: false, error: 'Interest name must be 80 characters or fewer.' });
        }

        const apiBase = getNeonApiUrl();
        let meta = await getRetentionFieldMeta(false);
        if (!meta.specialInterests) {
            meta = await getRetentionFieldMeta(true);
        }
        if (!meta.specialInterests) {
            return res.status(404).json({ success: false, error: 'Custom field "Special Interests" was not found in Neon One.' });
        }

        const fieldId = String(meta.specialInterests.id);

        // Fetch fresh full custom field definition from Neon One so we NEVER overwrite or lose existing options
        const getRes = await neonFetchWithRetry(`${apiBase}/customFields/${fieldId}`, { method: 'GET' });
        if (!getRes.ok) {
            const errText = await getRes.text();
            throw new Error(`Failed to fetch Special Interests field #${fieldId}: HTTP ${getRes.status} - ${errText}`);
        }

        const fieldDef = await getRes.json();
        const existingOptions = Array.isArray(fieldDef.optionValues) ? fieldDef.optionValues : [];

        // If option already exists (case-insensitive), return it idempotently
        const alreadyExists = existingOptions.find(
            opt => String(opt.name || '').trim().toLowerCase() === cleanName.toLowerCase()
        );
        if (alreadyExists) {
            const refreshed = await getRetentionFieldMeta(true);
            if (retentionReportsCache.fieldMeta && refreshed.specialInterests) {
                retentionReportsCache.fieldMeta.specialInterests = {
                    id: refreshed.specialInterests.id,
                    name: refreshed.specialInterests.name,
                    options: refreshed.specialInterests.options
                };
            }
            return res.json({
                success: true,
                alreadyExists: true,
                option: { id: String(alreadyExists.id), name: String(alreadyExists.name).trim() },
                options: refreshed.specialInterests?.options || []
            });
        }

        // Preserve all existing optionValues with their exact IDs and append the new option
        const updatedPayload = {
            ...fieldDef,
            optionValues: [
                ...existingOptions,
                {
                    name: cleanName,
                    visibleOnPublicForms: true,
                    visibleOnConstituentForms: true
                }
            ]
        };

        const putRes = await neonFetchWithRetry(`${apiBase}/customFields/${fieldId}`, {
            method: 'PUT',
            body: JSON.stringify(updatedPayload)
        });
        if (!putRes.ok) {
            const errText = await putRes.text();
            throw new Error(`Neon One rejected new Special Interest option: HTTP ${putRes.status} - ${errText}`);
        }

        // Force-refresh field metadata so we immediately get the new Neon option ID
        const refreshed = await getRetentionFieldMeta(true);
        const createdOpt = refreshed.specialInterests?.optionsByName?.[cleanName.toLowerCase()] || null;
        if (retentionReportsCache.fieldMeta && refreshed.specialInterests) {
            retentionReportsCache.fieldMeta.specialInterests = {
                id: refreshed.specialInterests.id,
                name: refreshed.specialInterests.name,
                options: refreshed.specialInterests.options
            };
        }

        console.log(`✅ [Retention API] Added new Special Interest option "${cleanName}" (ID ${createdOpt?.id || '?'}) to Neon field #${fieldId}`);
        res.json({
            success: true,
            option: createdOpt || { id: '', name: cleanName },
            options: refreshed.specialInterests?.options || []
        });
    } catch (err) {
        console.error('❌ [Retention API] POST /api/retention-reports/special-interests/options error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================================
// Per-Staff Retention Message Templates API
// ============================================================================
const RETENTION_TEMPLATES_FILE = path.join(__dirname, 'retention_templates.json');

function getStoredRetentionTemplatesMap() {
    try {
        if (fs.existsSync(RETENTION_TEMPLATES_FILE)) {
            const raw = fs.readFileSync(RETENTION_TEMPLATES_FILE, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') return parsed;
        }
    } catch (e) {
        console.warn('[Retention Templates] Error reading retention_templates.json:', e.message);
    }
    return {};
}

function saveStoredRetentionTemplatesMap(map) {
    try {
        fs.writeFileSync(RETENTION_TEMPLATES_FILE, JSON.stringify(map, null, 2), 'utf8');
        return true;
    } catch (e) {
        console.warn('[Retention Templates] Error writing retention_templates.json:', e.message);
        return false;
    }
}

app.get('/api/retention-templates/:staffId', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const staffId = String(req.params.staffId || '').trim();
    if (!staffId) {
        return res.status(400).json({ success: false, error: 'staffId is required.' });
    }
    const allMap = getStoredRetentionTemplatesMap();
    const entry = allMap[staffId] || null;
    res.json({
        success: true,
        staffId,
        templates: entry?.templates || null,
        updatedAt: entry?.updatedAt || null
    });
});

app.post('/api/retention-templates/:staffId', (req, res) => {
    try {
        const staffId = String(req.params.staffId || '').trim();
        const { templates, staffName } = req.body || {};
        if (!staffId) {
            return res.status(400).json({ success: false, error: 'staffId is required.' });
        }
        if (!Array.isArray(templates)) {
            return res.status(400).json({ success: false, error: 'templates array is required.' });
        }

        const sanitized = templates
            .filter(t => t && typeof t === 'object' && String(t.label || '').trim() && String(t.body || '').trim())
            .map((t, idx) => ({
                id: String(t.id || `tpl_${Date.now()}_${idx}`).trim(),
                label: String(t.label).trim().slice(0, 80),
                body: String(t.body).trim().slice(0, 2000),
                buckets: Array.isArray(t.buckets) ? t.buckets.map(String) : ['hot', 'lmbnt', 'lqbnt', 'atbnty', 'snoozed_nope']
            }));

        const allMap = getStoredRetentionTemplatesMap();
        const updatedAt = new Date().toISOString();
        allMap[staffId] = {
            staffId,
            staffName: String(staffName || '').trim(),
            templates: sanitized,
            updatedAt
        };
        saveStoredRetentionTemplatesMap(allMap);
        console.log(`✅ [Retention Templates] Saved ${sanitized.length} custom template(s) for staff #${staffId} (${staffName || 'Staff'})`);
        res.json({ success: true, staffId, templates: sanitized, updatedAt });
    } catch (err) {
        console.error('❌ [Retention Templates] POST error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/retention-templates/:staffId', (req, res) => {
    try {
        const staffId = String(req.params.staffId || '').trim();
        if (!staffId) {
            return res.status(400).json({ success: false, error: 'staffId is required.' });
        }
        const allMap = getStoredRetentionTemplatesMap();
        delete allMap[staffId];
        saveStoredRetentionTemplatesMap(allMap);
        res.json({ success: true, staffId, reset: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================================
// Neon One Cloud Sync: Buddy Bubble (Field 133, User-Generated) &
// Secret Bubble (Field 134, Staff-Only Private Connections)
// ============================================================================
async function resolveBubbleFieldMeta(fieldKey, fieldLabel) {
    let meta = await getRetentionFieldMeta(false);
    if (!meta[fieldKey]) {
        meta = await getRetentionFieldMeta(true);
    }
    if (!meta[fieldKey]?.id) {
        throw new Error(`Neon custom field "${fieldLabel}" was not found. Make sure it exists as an Account Multi-Line Text field.`);
    }
    return meta[fieldKey];
}

async function fetchNeonAccountForBubble(accountId) {
    const apiBase = getNeonApiUrl();
    const res = await neonFetchWithRetry(`${apiBase}/accounts/${encodeURIComponent(accountId)}`, {
        method: 'GET'
    });
    if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Failed to fetch Neon account #${accountId}: HTTP ${res.status} - ${errText}`);
    }
    const data = await res.json();
    const ind = data.individualAccount || data.companyAccount || {};
    const contact = ind.primaryContact || {};
    const first = String(contact.firstName || '').trim();
    const last = String(contact.lastName || '').trim();
    const pref = String(contact.preferredName || '').trim();
    const displayName = `${pref || first} ${last}`.trim() || `Account #${accountId}`;
    const customFields = Array.isArray(ind.accountCustomFields) ? ind.accountCustomFields : [];
    return { displayName, customFields };
}

function extractCustomFieldValue(customFields, fieldId, fieldName) {
    const targetId = String(fieldId || '').trim();
    const targetName = String(fieldName || '').trim().toLowerCase();
    const found = (customFields || []).find(
        f => String(f.id || '') === targetId || String(f.name || '').trim().toLowerCase() === targetName
    );
    return found && found.value !== undefined && found.value !== null ? String(found.value) : '';
}

async function patchNeonBubbleField(accountId, fieldId, serializedValue) {
    const apiBase = getNeonApiUrl();
    const res = await neonFetchWithRetry(`${apiBase}/accounts/${encodeURIComponent(accountId)}`, {
        method: 'PATCH',
        body: JSON.stringify({
            individualAccount: {
                accountCustomFields: [
                    {
                        id: String(fieldId),
                        value: serializedValue
                    }
                ]
            }
        })
    });
    if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Failed to patch Neon field #${fieldId} on account #${accountId}: HTTP ${res.status} - ${errText}`);
    }
}

function updateCachedBuddyBubble(accountId, parsedPayload) {
    const cachedRec = retentionReportsCache.recordsById.get(String(accountId));
    if (!cachedRec) return null;
    cachedRec.buddyBubble = {
        buddies: (parsedPayload.buddies || []).map(b => {
            const target = retentionReportsCache.recordsById.get(String(b.accountId));
            return { ...b, name: target?.name || b.name };
        }),
        customBubbles: (parsedPayload.customBubbles || []).map(g => ({
            id: g.id,
            name: g.name,
            icon: g.icon || '🫧',
            memberCount: Array.isArray(g.memberAccountIds) ? g.memberAccountIds.length : 0
        }))
    };
    return toClientParticipant(cachedRec);
}

function updateCachedSecretBubble(accountId, parsedPayload) {
    const cachedRec = retentionReportsCache.recordsById.get(String(accountId));
    if (!cachedRec) return null;
    cachedRec.secretBubble = (parsedPayload.connections || []).map(c => {
        const target = retentionReportsCache.recordsById.get(String(c.accountId));
        return { ...c, name: target?.name || c.name };
    });
    return toClientParticipant(cachedRec);
}

// GET /api/buddy-bubble/:accountId — Member-generated Buddy Bubble + Custom Bubbles from Neon One
app.get('/api/buddy-bubble/:accountId', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const accountId = String(req.params.accountId || '').trim();
        if (!accountId) {
            return res.status(400).json({ success: false, error: 'accountId is required.' });
        }

        const fieldDef = await resolveBubbleFieldMeta('buddyBubble', 'Buddy Bubble');
        const { customFields } = await fetchNeonAccountForBubble(accountId);
        const rawVal = extractCustomFieldValue(customFields, fieldDef.id, fieldDef.name);
        const parsed = parseBuddyBubbleJson(rawVal);

        res.json({
            success: true,
            accountId,
            updatedAt: parsed.updatedAt,
            buddies: parsed.buddies,
            customBubbles: parsed.customBubbles
        });
    } catch (err) {
        console.error('❌ [Buddy Bubble API] GET error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /api/buddy-bubble/:accountId — Sync Member-generated Buddy Bubble JSON directly to Neon One
app.post('/api/buddy-bubble/:accountId', async (req, res) => {
    try {
        const accountId = String(req.params.accountId || '').trim();
        if (!accountId) {
            return res.status(400).json({ success: false, error: 'accountId is required.' });
        }

        const { buddies, customBubbles, reciprocalBuddy } = req.body || {};
        const fieldDef = await resolveBubbleFieldMeta('buddyBubble', 'Buddy Bubble');

        // Always read existing Neon payload + displayName for User A so we preserve partial fields
        // AND automatically detect every buddy added for the first time for mutual reciprocal sync!
        const { displayName: ownerDisplayName, customFields: ownerCustomFields } =
            await fetchNeonAccountForBubble(accountId);
        const existingRawVal = extractCustomFieldValue(ownerCustomFields, fieldDef.id, fieldDef.name);
        const existingParsed = parseBuddyBubbleJson(existingRawVal);
        const previousBuddyIds = new Set(
            (existingParsed.buddies || []).map((b) => String(b.accountId || '').trim().toLowerCase())
        );

        const nextPayload = {
            v: 1,
            updatedAt: new Date().toISOString(),
            buddies: Array.isArray(buddies) ? buddies : existingParsed.buddies,
            customBubbles: Array.isArray(customBubbles) ? customBubbles : existingParsed.customBubbles
        };

        const serialized = serializeBuddyBubbleJson(nextPayload);
        await patchNeonBubbleField(accountId, fieldDef.id, serialized);
        const savedParsed = parseBuddyBubbleJson(serialized);
        updateCachedBuddyBubble(accountId, savedParsed);

        // Enforce mutual first-time pairing AND mutual custom bubble syncing in Neon One:
        // 1) Any buddy newly added to User A's Buddy Bubble for the first time (plus any explicit
        //    reciprocalBuddy target) automatically gets User A added into their Neon Buddy Bubble field.
        // 2) Any custom bubble created, edited, updated with members/check-ins, removed, or deleted
        //    automatically propagates to every affected member's Neon Buddy Bubble field too!
        const buddyReciprocalTargets = new Set();
        for (const b of savedParsed.buddies || []) {
            const bId = String(b.accountId || '').trim();
            if (bId && !previousBuddyIds.has(bId.toLowerCase())) {
                buddyReciprocalTargets.add(bId);
            }
        }
        if (reciprocalBuddy && reciprocalBuddy.targetAccountId) {
            const explicitTarget = String(reciprocalBuddy.targetAccountId).trim();
            if (explicitTarget) buddyReciprocalTargets.add(explicitTarget);
        }

        const customBubbleOps = computeCustomBubbleSyncOps(
            existingParsed.customBubbles,
            savedParsed.customBubbles,
            accountId
        );

        const ownerBuddyProfile =
            reciprocalBuddy && reciprocalBuddy.myProfile && typeof reciprocalBuddy.myProfile === 'object'
                ? {
                      ...reciprocalBuddy.myProfile,
                      accountId: String(accountId),
                      name: reciprocalBuddy.myProfile.name || ownerDisplayName,
                      addedAt: reciprocalBuddy.myProfile.addedAt || new Date().toISOString()
                  }
                : {
                      accountId: String(accountId),
                      name: ownerDisplayName,
                      addedAt: new Date().toISOString()
                  };

        // Helper to resolve lightweight buddy profiles for fellow members of a custom bubble
        // so when User B opens "Movie Night", they immediately see User A and co-members!
        const buddyMapById = new Map();
        for (const b of savedParsed.buddies || []) {
            if (b && b.accountId) buddyMapById.set(String(b.accountId).trim().toLowerCase(), b);
        }
        const resolveMemberBuddyProfile = (memberId) => {
            const cleanMId = String(memberId || '').trim();
            if (!cleanMId) return null;
            if (cleanMId.toLowerCase() === accountId.toLowerCase()) {
                return ownerBuddyProfile;
            }
            const knownBuddy = buddyMapById.get(cleanMId.toLowerCase());
            if (knownBuddy) {
                return {
                    accountId: knownBuddy.accountId,
                    name: knownBuddy.name,
                    preferredName: knownBuddy.preferredName,
                    pronouns: knownBuddy.pronouns,
                    tapCard: knownBuddy.tapCard,
                    level: knownBuddy.level,
                    levelBadge: knownBuddy.levelBadge,
                    levelTitle: knownBuddy.levelTitle,
                };
            }
            const cachedRec = retentionReportsCache?.recordsById?.get(cleanMId);
            if (cachedRec) {
                return {
                    accountId: cleanMId,
                    name: cachedRec.name || `Account #${cleanMId}`,
                    preferredName: cachedRec.preferredName || undefined,
                };
            }
            return {
                accountId: cleanMId,
                name: `Account #${cleanMId}`,
            };
        };

        // Union all affected real numeric target accounts so each target is fetched & patched ONCE
        const allTargetIdsSet = new Set();
        for (const tid of buddyReciprocalTargets) allTargetIdsSet.add(tid);
        for (const tid of customBubbleOps.keys()) allTargetIdsSet.add(tid);

        const targetsList = Array.from(allTargetIdsSet).filter(
            (tid) =>
                tid.toLowerCase() !== accountId.toLowerCase() &&
                /^\d+$/.test(tid) // Only patch real numeric Neon account IDs
        );

        const syncedTargetIds = [];
        const syncedGroupTargetIds = [];

        for (let i = 0; i < targetsList.length; i++) {
            const targetId = targetsList[i];
            if (i > 0) await sleep(160);
            try {
                const { customFields: targetFields } = await fetchNeonAccountForBubble(targetId);
                const targetRaw = extractCustomFieldValue(targetFields, fieldDef.id, fieldDef.name);
                let nextTargetPayload = parseBuddyBubbleJson(targetRaw);

                // A. Mutual buddy pairing
                if (buddyReciprocalTargets.has(targetId)) {
                    nextTargetPayload = mergeBuddyIntoPayload(nextTargetPayload, ownerBuddyProfile, targetId);
                }

                // B. Mutual custom bubble upserts & removals
                const groupOps = customBubbleOps.get(targetId);
                let touchedGroups = false;
                if (groupOps) {
                    for (const grp of groupOps.upsertGroups || []) {
                        const fellowProfiles = (grp.memberAccountIds || [])
                            .filter((mId) => String(mId).trim().toLowerCase() !== targetId.toLowerCase())
                            .map((mId) => resolveMemberBuddyProfile(mId))
                            .filter(Boolean);
                        // Always make sure actor (ownerBuddyProfile) is included so target sees who added them
                        if (
                            !fellowProfiles.some(
                                (p) => String(p.accountId).trim().toLowerCase() === accountId.toLowerCase()
                            )
                        ) {
                            fellowProfiles.unshift(ownerBuddyProfile);
                        }
                        nextTargetPayload = upsertCustomBubbleInPayload(
                            nextTargetPayload,
                            grp,
                            targetId,
                            fellowProfiles
                        );
                        touchedGroups = true;
                    }
                    for (const remGroupId of groupOps.removeGroupIds || []) {
                        nextTargetPayload = removeCustomBubbleFromPayload(nextTargetPayload, remGroupId);
                        touchedGroups = true;
                    }
                }

                const targetSerialized = serializeBuddyBubbleJson(nextTargetPayload);
                await patchNeonBubbleField(targetId, fieldDef.id, targetSerialized);
                updateCachedBuddyBubble(targetId, parseBuddyBubbleJson(targetSerialized));
                syncedTargetIds.push(targetId);
                if (touchedGroups) syncedGroupTargetIds.push(targetId);
            } catch (recErr) {
                console.warn(`⚠️ [Buddy Bubble API] Reciprocal sync to #${targetId} failed:`, recErr.message);
            }
        }

        const reciprocalSynced = syncedTargetIds.length > 0;

        console.log(
            `✅ [Buddy Bubble API] Synced Neon Field #${fieldDef.id} for account #${accountId} ` +
            `(${savedParsed.buddies.length} buddies, ${savedParsed.customBubbles.length} groups` +
            `${reciprocalSynced ? ` + mutual sync to #${syncedTargetIds.join(', #')}` : ''})`
        );

        res.json({
            success: true,
            accountId,
            updatedAt: savedParsed.updatedAt,
            buddies: savedParsed.buddies,
            customBubbles: savedParsed.customBubbles,
            reciprocalSynced,
            reciprocalAccountIds: syncedTargetIds,
            customBubbleSyncedAccountIds: syncedGroupTargetIds
        });
    } catch (err) {
        console.error('❌ [Buddy Bubble API] POST error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /api/secret-bubble/connect — Staff-only bidirectional connection stored in Neon "Secret Bubble" (Field 134)
app.post('/api/secret-bubble/connect', async (req, res) => {
    try {
        const {
            accountIdA,
            accountIdB,
            label = 'Friend',
            reciprocalLabel,
            note = '',
            staffName = 'Staff'
        } = req.body || {};

        const idA = String(accountIdA || '').trim();
        const idB = String(accountIdB || '').trim();
        if (!idA || !idB) {
            return res.status(400).json({ success: false, error: 'Both accountIdA and accountIdB are required.' });
        }
        if (idA.toLowerCase() === idB.toLowerCase()) {
            return res.status(400).json({ success: false, error: 'Cannot connect an account to itself.' });
        }

        const fieldDef = await resolveBubbleFieldMeta('secretBubble', 'Secret Bubble');
        const [accA, accB] = await Promise.all([
            fetchNeonAccountForBubble(idA),
            fetchNeonAccountForBubble(idB)
        ]);

        const cleanLabel = String(label || 'Friend').trim() || 'Friend';
        const inverseLabel = String(reciprocalLabel || getReciprocalSecretLabel(cleanLabel)).trim() || cleanLabel;
        const cleanNote = String(note || '').trim();
        const cleanStaff = String(staffName || 'Staff').trim();
        const nowIso = new Date().toISOString();

        const rawA = extractCustomFieldValue(accA.customFields, fieldDef.id, fieldDef.name);
        const rawB = extractCustomFieldValue(accB.customFields, fieldDef.id, fieldDef.name);

        const nextA = upsertSecretConnection(
            rawA,
            {
                accountId: idB,
                name: accB.displayName,
                label: cleanLabel,
                note: cleanNote,
                addedBy: cleanStaff,
                addedAt: nowIso
            },
            idA
        );

        const nextB = upsertSecretConnection(
            rawB,
            {
                accountId: idA,
                name: accA.displayName,
                label: inverseLabel,
                note: cleanNote,
                addedBy: cleanStaff,
                addedAt: nowIso
            },
            idB
        );

        const serializedA = serializeSecretBubbleJson(nextA);
        const serializedB = serializeSecretBubbleJson(nextB);

        await Promise.all([
            patchNeonBubbleField(idA, fieldDef.id, serializedA),
            patchNeonBubbleField(idB, fieldDef.id, serializedB)
        ]);

        const participantA = updateCachedSecretBubble(idA, parseSecretBubbleJson(serializedA));
        const participantB = updateCachedSecretBubble(idB, parseSecretBubbleJson(serializedB));

        console.log(
            `✅ [Secret Bubble API] Connected #${idA} (${accA.displayName}) ↔ #${idB} (${accB.displayName}) ` +
            `as "${cleanLabel}" / "${inverseLabel}" by ${cleanStaff}`
        );

        res.json({
            success: true,
            accountIdA: idA,
            accountIdB: idB,
            label: cleanLabel,
            reciprocalLabel: inverseLabel,
            secretBubbleA: parseSecretBubbleJson(serializedA).connections,
            secretBubbleB: parseSecretBubbleJson(serializedB).connections,
            participantA,
            participantB
        });
    } catch (err) {
        console.error('❌ [Secret Bubble API] connect error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /api/secret-bubble/disconnect — Remove staff-only Secret Bubble link from both Neon accounts
app.post('/api/secret-bubble/disconnect', async (req, res) => {
    try {
        const { accountIdA, accountIdB } = req.body || {};
        const idA = String(accountIdA || '').trim();
        const idB = String(accountIdB || '').trim();
        if (!idA || !idB) {
            return res.status(400).json({ success: false, error: 'Both accountIdA and accountIdB are required.' });
        }

        const fieldDef = await resolveBubbleFieldMeta('secretBubble', 'Secret Bubble');
        const [accA, accB] = await Promise.all([
            fetchNeonAccountForBubble(idA),
            fetchNeonAccountForBubble(idB)
        ]);

        const rawA = extractCustomFieldValue(accA.customFields, fieldDef.id, fieldDef.name);
        const rawB = extractCustomFieldValue(accB.customFields, fieldDef.id, fieldDef.name);

        const nextA = removeSecretConnection(rawA, idB);
        const nextB = removeSecretConnection(rawB, idA);

        const serializedA = serializeSecretBubbleJson(nextA);
        const serializedB = serializeSecretBubbleJson(nextB);

        await Promise.all([
            patchNeonBubbleField(idA, fieldDef.id, serializedA),
            patchNeonBubbleField(idB, fieldDef.id, serializedB)
        ]);

        const participantA = updateCachedSecretBubble(idA, parseSecretBubbleJson(serializedA));
        const participantB = updateCachedSecretBubble(idB, parseSecretBubbleJson(serializedB));

        console.log(`✅ [Secret Bubble API] Disconnected #${idA} ↔ #${idB}`);

        res.json({
            success: true,
            accountIdA: idA,
            accountIdB: idB,
            secretBubbleA: parseSecretBubbleJson(serializedA).connections,
            secretBubbleB: parseSecretBubbleJson(serializedB).connections,
            participantA,
            participantB
        });
    } catch (err) {
        console.error('❌ [Secret Bubble API] disconnect error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================================
// Outreach Reports: Live Neon Events & Event Registrations API (5m cached)
// ============================================================================
const OUTREACH_EVENTS_CACHE_TTL_MS = 5 * 60 * 1000;
let outreachEventsCache = { timestamp: 0, events: [] };
let outreachEventsInFlight = null;
const outreachEventRegistrationsCache = new Map(); // eventId -> { timestamp, eventId, totalRegistrants, attendedCount, registrants }

function isCanceledRegistrationStatus(status) {
    const s = String(status || '').trim().toUpperCase();
    return ['CANCELED', 'CANCELLED', 'FAILED', 'REFUNDED', 'DECLINED', 'VOIDED', 'DELETED'].includes(s);
}

app.get('/api/outreach/events', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const forceRefresh = req.query.refresh === 'true';
        const now = Date.now();

        if (!forceRefresh && outreachEventsCache.timestamp > 0 && now - outreachEventsCache.timestamp < OUTREACH_EVENTS_CACHE_TTL_MS) {
            return res.json({ success: true, cached: true, events: outreachEventsCache.events });
        }

        if (!outreachEventsInFlight) {
            outreachEventsInFlight = (async () => {
                const apiBase = getNeonApiUrl();
                const allEvents = [];
                let currentPage = 0;
                let totalPages = 1;

                while (currentPage < totalPages && currentPage < 20) {
                    if (currentPage > 0) await sleep(220);
                    const evRes = await neonFetchWithRetry(
                        `${apiBase}/events?pageSize=200&currentPage=${currentPage}`,
                        { method: 'GET' }
                    );
                    if (!evRes.ok) {
                        const errText = await evRes.text();
                        throw new Error(`Neon events fetch failed: HTTP ${evRes.status} - ${errText}`);
                    }
                    const data = await evRes.json();
                    const list = Array.isArray(data.events) ? data.events : [];
                    allEvents.push(...list);
                    totalPages = data.pagination?.totalPages ?? 1;
                    currentPage++;
                }

                const normalized = allEvents
                    .map((ev) => {
                        const startIso = parseFlexibleDateToISO(ev.startDate || ev.eventDates?.startDate);
                        const endIso = parseFlexibleDateToISO(ev.endDate || ev.eventDates?.endDate);
                        return {
                            id: String(ev.id || '').trim(),
                            name: String(ev.name || `Event #${ev.id}`).trim(),
                            startDate: startIso,
                            startDateFormatted: startIso ? formatISOToMMDDYY(startIso) : '',
                            endDate: endIso,
                            archived: Boolean(ev.archived),
                            publishEvent: ev.publishEvent !== false,
                            category: String(ev.category?.name || ev.category || '').trim()
                        };
                    })
                    .filter((ev) => ev.id && ev.name)
                    .sort((a, b) => {
                        if (a.archived !== b.archived) return a.archived ? 1 : -1;
                        if (a.startDate && b.startDate && a.startDate !== b.startDate) {
                            return b.startDate.localeCompare(a.startDate);
                        }
                        if (a.startDate && !b.startDate) return -1;
                        if (!a.startDate && b.startDate) return 1;
                        return a.name.localeCompare(b.name);
                    });

                outreachEventsCache = { timestamp: Date.now(), events: normalized };
                console.log(`✅ [Outreach Events API] Loaded ${normalized.length} Neon events.`);
                return normalized;
            })().finally(() => {
                outreachEventsInFlight = null;
            });
        }

        const normalized = await outreachEventsInFlight;
        res.json({ success: true, cached: false, events: normalized });
    } catch (err) {
        console.error('❌ [Outreach Events API] GET /api/outreach/events error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

async function fetchRegistrationsForSingleEvent(eventId, forceRefresh = false) {
    const cleanId = String(eventId || '').trim();
    const now = Date.now();
    const cached = outreachEventRegistrationsCache.get(cleanId);
    if (!forceRefresh && cached && now - cached.timestamp < OUTREACH_EVENTS_CACHE_TTL_MS) {
        return cached;
    }

    const apiBase = getNeonApiUrl();
    const byAccount = new Map();
    let currentPage = 0;
    let totalPages = 1;

    while (currentPage < totalPages && currentPage < 25) {
        if (currentPage > 0) await sleep(220);
        const regRes = await neonFetchWithRetry(
            `${apiBase}/events/${encodeURIComponent(cleanId)}/eventRegistrations?pageSize=200&currentPage=${currentPage}`,
            { method: 'GET' }
        );
        if (!regRes.ok) {
            const errText = await regRes.text();
            throw new Error(`Neon eventRegistrations fetch failed for event #${cleanId}: HTTP ${regRes.status} - ${errText}`);
        }
        const data = await regRes.json();
        const regs = Array.isArray(data.eventRegistrations) ? data.eventRegistrations : [];

        for (const reg of regs) {
            const regDateIso = parseFlexibleDateToISO(reg.registrationDateTime);
            const fallbackAccountId = String(reg.registrantAccountId || '').trim();
            const tickets = Array.isArray(reg.tickets) ? reg.tickets : [];
            let sawAnyAttendee = false;

            for (const ticket of tickets) {
                const attendees = Array.isArray(ticket.attendees) ? ticket.attendees : [];
                for (const att of attendees) {
                    sawAnyAttendee = true;
                    if (isCanceledRegistrationStatus(att.registrationStatus)) continue;
                    const accId = String(att.accountId || att.registrantAccountId || fallbackAccountId).trim();
                    if (!accId) continue;

                    const attDateIso = parseFlexibleDateToISO(att.registrationDate) || regDateIso;
                    const attended = Boolean(att.markedAttended);
                    const existing = byAccount.get(accId);
                    if (existing) {
                        existing.attended = existing.attended || attended;
                        if (attDateIso && (!existing.registrationDate || attDateIso > existing.registrationDate)) {
                            existing.registrationDate = attDateIso;
                            existing.registrationDateFormatted = formatISOToMMDDYY(attDateIso);
                        }
                    } else {
                        byAccount.set(accId, {
                            accountId: accId,
                            attended,
                            registrationDate: attDateIso || null,
                            registrationDateFormatted: attDateIso ? formatISOToMMDDYY(attDateIso) : '',
                            status: String(att.registrationStatus || 'SUCCEEDED').trim()
                        });
                    }
                }
            }

            if (!sawAnyAttendee && fallbackAccountId) {
                if (!byAccount.has(fallbackAccountId)) {
                    byAccount.set(fallbackAccountId, {
                        accountId: fallbackAccountId,
                        attended: false,
                        registrationDate: regDateIso || null,
                        registrationDateFormatted: regDateIso ? formatISOToMMDDYY(regDateIso) : '',
                        status: 'SUCCEEDED'
                    });
                }
            }
        }

        totalPages = data.pagination?.totalPages ?? 1;
        currentPage++;
    }

    const registrants = Array.from(byAccount.values());
    const attendedCount = registrants.filter((r) => r.attended).length;
    const entry = {
        timestamp: Date.now(),
        eventId: cleanId,
        totalRegistrants: registrants.length,
        attendedCount,
        registrants
    };
    outreachEventRegistrationsCache.set(cleanId, entry);
    return entry;
}

app.get('/api/outreach/events/registrations', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const forceRefresh = req.query.refresh === 'true';
        const rawIds = String(req.query.eventIds || '').trim();
        if (!rawIds) {
            return res.json({ success: true, events: {} });
        }

        const eventIds = [...new Set(rawIds.split(',').map((s) => s.trim()).filter(Boolean))].slice(0, 25);
        const eventsMap = {};

        for (let i = 0; i < eventIds.length; i++) {
            const evId = eventIds[i];
            if (i > 0 && !outreachEventRegistrationsCache.has(evId)) {
                await sleep(180);
            }
            const entry = await fetchRegistrationsForSingleEvent(evId, forceRefresh);
            eventsMap[evId] = {
                eventId: entry.eventId,
                totalRegistrants: entry.totalRegistrants,
                attendedCount: entry.attendedCount,
                registrants: entry.registrants
            };
        }

        res.json({ success: true, events: eventsMap });
    } catch (err) {
        console.error('❌ [Outreach Events API] GET /api/outreach/events/registrations error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================================
// Outreach Club Report API (Club Check-Ins + Active Neon Club Memberships)
// ============================================================================
const OUTREACH_CLUBS_CACHE_TTL_MS = 5 * 60 * 1000;
let outreachClubsCache = { timestamp: 0, referenceDate: '', clubs: [] };
let outreachClubsBuildInFlight = null;

function normalizeClubInfo(rawName) {
    let cleaned = String(rawName || '').trim();
    if (!cleaned) return null;

    cleaned = cleaned.replace(/\s+check[\s-]*in$/i, '').trim();
    cleaned = cleaned.replace(/\s+membership$/i, '').trim();
    const withoutSponsored = cleaned.replace(/^sponsored\s+/i, '').trim();

    let key = withoutSponsored
        .toLowerCase()
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    if (!key || key === 'club') return null;

    if (key === 'creative teens club' || key === 'creative teen club' || key === 'teens club') {
        key = 'teen club';
    }

    let displayName = withoutSponsored;
    if (key === 'teen club') {
        displayName = 'Creative Teens Club';
    } else if (key === 'drawing and storytelling club') {
        displayName = 'Drawing & Storytelling Club';
    }

    return { key, displayName };
}

async function buildOutreachClubsData(forceRefresh = false) {
    const now = Date.now();
    const retentionFresh =
        !forceRefresh &&
        retentionReportsCache.timestamp > 0 &&
        (now - retentionReportsCache.timestamp < RETENTION_REPORTS_CACHE_TTL_MS);

    let retentionData;
    if (retentionFresh) {
        retentionData = retentionReportsCache;
    } else {
        if (!retentionBuildInFlight) {
            retentionBuildInFlight = buildRetentionReportsCache(forceRefresh).finally(() => {
                retentionBuildInFlight = null;
            });
        }
        retentionData = await retentionBuildInFlight;
    }

    const todayISO = getLocalDateString();
    const apiBase = getNeonApiUrl();

    // Map<clubKey, { id, name, checkInSubjects: Set, membershipLevels: Map, accounts: Map }>
    const clubsMap = new Map();
    const ensureClub = (key, displayName) => {
        if (!clubsMap.has(key)) {
            clubsMap.set(key, {
                id: key,
                name: displayName,
                checkInSubjects: new Set(),
                membershipLevels: new Map(),
                accounts: new Map()
            });
        }
        return clubsMap.get(key);
    };

    const ensureClubAccount = (club, accountId) => {
        if (!club.accounts.has(accountId)) {
            club.accounts.set(accountId, {
                accountId,
                checkedInToday: false,
                checkedInThisWeek: false,
                isActiveClubMember: false,
                membershipLevelId: null,
                membershipLevelName: '',
                membershipTermStart: null,
                membershipTermEnd: null,
                membershipTermEndFormatted: '',
                clubCheckInCount: 0,
                lastClubCheckInDate: null,
                lastClubCheckInDateFormatted: '',
                daysSinceLastClubCheckIn: null
            });
        }
        return club.accounts.get(accountId);
    };

    // 1. Scan ALL un-truncated club check-ins from retentionReportsCache
    for (const [accountId, rec] of retentionData.recordsById.entries()) {
        const checkIns = Array.isArray(rec.allCheckIns) ? rec.allCheckIns : [];
        for (const ci of checkIns) {
            if (ci.type !== 'club') continue;
            const info = normalizeClubInfo(ci.subject);
            if (!info) continue;

            const club = ensureClub(info.key, info.displayName);
            club.checkInSubjects.add(ci.subject);

            const entry = ensureClubAccount(club, accountId);
            entry.clubCheckInCount += 1;

            const ciDate = parseFlexibleDateToISO(ci.date);
            if (ciDate) {
                const diff = diffDaysISO(ciDate, todayISO);
                if (ciDate === todayISO) {
                    entry.checkedInToday = true;
                }
                if (diff !== null && diff >= 0 && diff <= 7) {
                    entry.checkedInThisWeek = true;
                }
                if (!entry.lastClubCheckInDate || ciDate > entry.lastClubCheckInDate) {
                    entry.lastClubCheckInDate = ciDate;
                    entry.lastClubCheckInDateFormatted = formatISOToMMDDYY(ciDate);
                    entry.daysSinceLastClubCheckIn = diff !== null ? Math.max(0, diff) : null;
                }
            }
        }
    }

    // 2. Fetch active Club Membership Levels from Neon One
    const clubLevelIdToClubKey = new Map();
    const clubLevels = [];
    try {
        const lvlRes = await neonFetchWithRetry(
            `${apiBase}/memberships/levels?status=ACTIVE`,
            { method: 'GET' }
        );
        if (lvlRes.ok) {
            const lvlData = await lvlRes.json();
            const levels = Array.isArray(lvlData.membershipLevels) ? lvlData.membershipLevels : [];
            for (const lvl of levels) {
                const desc = String(lvl.description || lvl.name || '').trim();
                if (!desc.toLowerCase().includes('club')) continue;
                const info = normalizeClubInfo(desc);
                if (!info) continue;

                const lvlId = String(lvl.id || '').trim();
                if (!lvlId) continue;

                const club = ensureClub(info.key, info.displayName);
                club.membershipLevels.set(lvlId, { id: lvlId, name: desc });
                clubLevelIdToClubKey.set(lvlId, info.key);
                clubLevels.push({ id: lvlId, name: desc, clubKey: info.key });
            }
        } else {
            console.warn(`⚠️ [Outreach Clubs API] Failed fetching membership levels: HTTP ${lvlRes.status}`);
        }
    } catch (err) {
        console.warn('⚠️ [Outreach Clubs API] Membership levels fetch error:', err.message);
    }

    // 3. Find all active accounts enrolled in any Club Membership Level, then verify exact active memberships
    const candidateAccountIds = new Set();
    for (let i = 0; i < clubLevels.length; i++) {
        const lvl = clubLevels[i];
        try {
            if (i > 0) await sleep(180);
            const rows = await fetchPaginatedNeonSearch(
                '/accounts/search',
                [
                    { field: 'Membership Level', operator: 'EQUAL', value: lvl.id },
                    { field: 'Account Current Membership Status', operator: 'EQUAL', value: 'Active' }
                ],
                ['Account ID'],
                { pageSize: 200, maxPages: 5, delayMs: 200 }
            );
            for (const row of rows) {
                const accId = String(row['Account ID'] || '').trim();
                if (accId) candidateAccountIds.add(accId);
            }
        } catch (err) {
            console.warn(`⚠️ [Outreach Clubs API] Account search failed for level ${lvl.id} (${lvl.name}):`, err.message);
        }
    }

    const candidateList = Array.from(candidateAccountIds);
    for (let i = 0; i < candidateList.length; i++) {
        const accId = candidateList[i];
        try {
            if (i > 0) await sleep(140);
            const memRes = await neonFetchWithRetry(
                `${apiBase}/accounts/${encodeURIComponent(accId)}/memberships?pageSize=50&currentPage=0`,
                { method: 'GET' }
            );
            if (!memRes.ok) continue;
            const memData = await memRes.json();
            const memberships = Array.isArray(memData.memberships) ? memData.memberships : [];

            for (const m of memberships) {
                if (m.isActive !== true) continue;
                const statusUpper = String(m.status || '').trim().toUpperCase();
                if (statusUpper && isCanceledRegistrationStatus(statusUpper)) continue;
                if (statusUpper === 'PENDING') continue;

                const lvlId = String(m.membershipLevel?.id || '').trim();
                const lvlName = String(m.membershipLevel?.name || '').trim();
                let clubKey = clubLevelIdToClubKey.get(lvlId);
                if (!clubKey && lvlName.toLowerCase().includes('club')) {
                    const fallbackInfo = normalizeClubInfo(lvlName);
                    if (fallbackInfo) {
                        ensureClub(fallbackInfo.key, fallbackInfo.displayName);
                        clubKey = fallbackInfo.key;
                    }
                }
                if (!clubKey) continue;

                const club = clubsMap.get(clubKey);
                if (!club) continue;

                const entry = ensureClubAccount(club, accId);
                entry.isActiveClubMember = true;
                entry.membershipLevelId = lvlId || entry.membershipLevelId;
                entry.membershipLevelName = lvlName || entry.membershipLevelName;
                const termStart = parseFlexibleDateToISO(m.termStartDate);
                const termEnd = parseFlexibleDateToISO(m.termEndDate);
                entry.membershipTermStart = termStart || entry.membershipTermStart;
                if (termEnd && (!entry.membershipTermEnd || termEnd > entry.membershipTermEnd)) {
                    entry.membershipTermEnd = termEnd;
                    entry.membershipTermEndFormatted = formatISOToMMDDYY(termEnd);
                }
            }
        } catch (err) {
            console.warn(`⚠️ [Outreach Clubs API] Membership verify error for account #${accId}:`, err.message);
        }
    }

    // 4. Finalize club buckets with group assignments & summary counts
    const clubs = Array.from(clubsMap.values())
        .map((club) => {
            const records = [];
            let thisWeekCount = 0;
            let activeMemberCount = 0;
            let memberNotThisWeekCount = 0;
            let lastMonthCount = 0;
            let everCount = 0;

            for (const entry of club.accounts.values()) {
                let group = 'ever';
                if (entry.checkedInThisWeek) {
                    group = 'checked_in_this_week';
                    thisWeekCount++;
                } else if (entry.isActiveClubMember) {
                    group = 'club_member';
                    memberNotThisWeekCount++;
                } else if (
                    entry.daysSinceLastClubCheckIn !== null &&
                    entry.daysSinceLastClubCheckIn > 7 &&
                    entry.daysSinceLastClubCheckIn <= 30
                ) {
                    group = 'last_month';
                    lastMonthCount++;
                } else {
                    group = 'ever';
                    everCount++;
                }

                if (entry.isActiveClubMember) {
                    activeMemberCount++;
                }

                records.push({
                    ...entry,
                    group
                });
            }

            return {
                id: club.id,
                name: club.name,
                checkInSubjects: Array.from(club.checkInSubjects).sort(),
                membershipLevels: Array.from(club.membershipLevels.values()),
                thisWeekCount,
                todayCount: thisWeekCount,
                activeMemberCount,
                memberNotThisWeekCount,
                memberNotTodayCount: memberNotThisWeekCount,
                lastMonthCount,
                everCount,
                totalUniqueAccounts: records.length,
                records
            };
        })
        .sort((a, b) => {
            if (b.thisWeekCount !== a.thisWeekCount) return b.thisWeekCount - a.thisWeekCount;
            if (b.activeMemberCount !== a.activeMemberCount) return b.activeMemberCount - a.activeMemberCount;
            if (b.totalUniqueAccounts !== a.totalUniqueAccounts) return b.totalUniqueAccounts - a.totalUniqueAccounts;
            return a.name.localeCompare(b.name);
        });

    outreachClubsCache = {
        timestamp: Date.now(),
        referenceDate: todayISO,
        clubs
    };

    console.log(
        `✅ [Outreach Clubs API] Built ${clubs.length} clubs from ${candidateList.length} verified club-member accounts.`
    );
    return outreachClubsCache;
}

app.get('/api/outreach/clubs', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const forceRefresh = req.query.refresh === 'true';
        const now = Date.now();

        if (
            !forceRefresh &&
            outreachClubsCache.timestamp > 0 &&
            now - outreachClubsCache.timestamp < OUTREACH_CLUBS_CACHE_TTL_MS
        ) {
            return res.json({
                success: true,
                cached: true,
                referenceDate: outreachClubsCache.referenceDate,
                clubs: outreachClubsCache.clubs
            });
        }

        if (!outreachClubsBuildInFlight) {
            outreachClubsBuildInFlight = buildOutreachClubsData(forceRefresh).finally(() => {
                outreachClubsBuildInFlight = null;
            });
        }
        const result = await outreachClubsBuildInFlight;

        res.json({
            success: true,
            cached: false,
            referenceDate: result.referenceDate,
            clubs: result.clubs
        });
    } catch (err) {
        console.error('❌ [Outreach Clubs API] GET /api/outreach/clubs error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================================
// App Feedback — Bug Reports & Feature Ideas (Persisted in Neon One Activities)
// ============================================================================
const FEEDBACK_META_MARKER = '[SM_FEEDBACK_META]';
const FEEDBACK_FALLBACK_FILE = path.join(__dirname, 'app_feedback_fallback.json');
const APP_FEEDBACK_CACHE_TTL_MS = 3 * 60 * 1000;

let appFeedbackCache = {
    timestamp: 0,
    items: []
};

function loadFallbackFeedbackItems() {
    try {
        if (fs.existsSync(FEEDBACK_FALLBACK_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(FEEDBACK_FALLBACK_FILE, 'utf8'));
            if (Array.isArray(parsed)) return parsed;
        }
    } catch (_) {}
    return [];
}

function saveFallbackFeedbackItems(items) {
    try {
        fs.writeFileSync(FEEDBACK_FALLBACK_FILE, JSON.stringify(items, null, 2), 'utf8');
    } catch (_) {}
}

function normalizeFeedbackType(raw) {
    const clean = String(raw || '').trim().toLowerCase();
    return clean === 'idea' || clean === 'feature' || clean === 'suggestion' ? 'idea' : 'bug';
}

function normalizeFeedbackStatus(raw) {
    const clean = String(raw || '').trim().toLowerCase();
    if (clean === 'in_progress' || clean === 'in progress') return 'in_progress';
    if (clean === 'resolved' || clean === 'done' || clean === 'completed') return 'resolved';
    if (clean === 'wont_fix' || clean === "won't fix" || clean === 'deferred' || clean === 'closed') return 'wont_fix';
    return 'open';
}

function feedbackStatusToNeonStatusId(status) {
    const norm = normalizeFeedbackStatus(status);
    if (norm === 'resolved') return '4'; // Completed
    if (norm === 'in_progress') return '2'; // In Progress
    if (norm === 'wont_fix') return '3'; // Deferred
    return '1'; // Not Started / Open
}

function buildFeedbackNoteText(meta, description) {
    const typeLabel = meta.type === 'idea' ? 'Feature Idea' : 'Bug Report';
    const submitterParts = [];
    if (meta.submitterName) submitterParts.push(meta.submitterName);
    if (meta.submitterAccountId) submitterParts.push(`Account #${meta.submitterAccountId}`);
    if (meta.submitterEmail) submitterParts.push(meta.submitterEmail);
    const submitterLine = submitterParts.length > 0 ? submitterParts.join(' | ') : 'Anonymous / Guest';

    const lines = [
        `Type: ${typeLabel}`,
        `Status: ${meta.status}`,
        `Submitted By: ${submitterLine}`,
        ...(meta.pageUrl ? [`Page: ${meta.pageUrl}`] : []),
        ...(meta.appVersion ? [`App Version: v${meta.appVersion}`] : []),
        '',
        'Details:',
        String(description || '').trim(),
    ];

    if (meta.devNotes && String(meta.devNotes).trim()) {
        lines.push('', `Developer Notes: ${String(meta.devNotes).trim()}`);
    }

    const compactMeta = {
        v: 1,
        type: meta.type,
        status: meta.status,
        title: meta.title,
        pageUrl: meta.pageUrl || '',
        appVersion: meta.appVersion || '',
        submitterAccountId: meta.submitterAccountId || '',
        submitterName: meta.submitterName || '',
        submitterEmail: meta.submitterEmail || '',
        userAgent: meta.userAgent || '',
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
        devNotes: meta.devNotes || ''
    };

    lines.push('', `${FEEDBACK_META_MARKER}${JSON.stringify(compactMeta)}`);
    return lines.join('\n');
}

function parseFeedbackActivityRow(row) {
    const id = String(row['Activity ID'] || row.id || '').trim();
    const subject = String(row['Activity Subject'] || row.subject || '').trim();
    const rawNote = String(row['Activity Note'] || row.note || '');
    const neonDate = String(row['Activity Start Date'] || row.activityDates?.startDate || '').trim();
    const neonStatus = String(row['Activity Status'] || row.status?.name || '').trim();
    const neonAccountId = String(row['Activity Contact Account ID'] || '').trim();
    const neonAccountName = String(row['Account Name'] || '').trim();

    let meta = {};
    let readableBody = rawNote;
    const markerIdx = rawNote.indexOf(FEEDBACK_META_MARKER);
    if (markerIdx >= 0) {
        readableBody = rawNote.slice(0, markerIdx).trim();
        const jsonStr = rawNote.slice(markerIdx + FEEDBACK_META_MARKER.length).trim();
        try {
            const parsed = JSON.parse(jsonStr);
            if (parsed && typeof parsed === 'object') meta = parsed;
        } catch (_) {}
    }

    // Extract the user-entered description from readableBody
    let description = readableBody;
    const detailsMatch = readableBody.match(/Details:\s*\n([\s\S]*?)(?:\n\nDeveloper Notes:|$)/i);
    if (detailsMatch && detailsMatch[1] !== undefined) {
        description = detailsMatch[1].trim();
    }

    const inferredType =
        meta.type ||
        (subject.toLowerCase().includes('[idea]') ? 'idea' : 'bug');

    const inferredTitle =
        meta.title ||
        subject.replace(/^App Feedback\s*(\[(?:Bug|Idea)\])?\s*:\s*/i, '').trim() ||
        subject ||
        'Untitled Report';

    const inferredStatus = meta.status
        ? normalizeFeedbackStatus(meta.status)
        : normalizeFeedbackStatus(neonStatus);

    return {
        id,
        source: 'neon',
        type: normalizeFeedbackType(inferredType),
        status: inferredStatus,
        title: inferredTitle,
        description,
        pageUrl: meta.pageUrl || '',
        appVersion: meta.appVersion || '',
        submitterAccountId: meta.submitterAccountId || neonAccountId || '',
        submitterName: meta.submitterName || neonAccountName || 'Guest',
        submitterEmail: meta.submitterEmail || '',
        userAgent: meta.userAgent || '',
        devNotes: meta.devNotes || '',
        createdAt: meta.createdAt || (neonDate ? `${parseFlexibleDateToISO(neonDate) || neonDate}T12:00:00.000Z` : new Date().toISOString()),
        updatedAt: meta.updatedAt || meta.createdAt || (neonDate ? `${parseFlexibleDateToISO(neonDate) || neonDate}T12:00:00.000Z` : new Date().toISOString())
    };
}

async function resolveFallbackFeedbackAccountId() {
    // Prefer an existing cached account ID if retention cache is warm
    if (retentionReportsCache?.recordsById?.size > 0) {
        const firstKey = retentionReportsCache.recordsById.keys().next().value;
        if (firstKey && /^\d+$/.test(String(firstKey))) {
            return String(firstKey);
        }
    }
    try {
        const rows = await fetchPaginatedNeonSearch(
            '/accounts/search',
            [{ field: 'Account ID', operator: 'NOT_BLANK' }],
            ['Account ID'],
            { pageSize: 1, maxPages: 1, delayMs: 0 }
        );
        const id = String(rows?.[0]?.['Account ID'] || '').trim();
        if (/^\d+$/.test(id)) return id;
    } catch (_) {}
    return null;
}

async function fetchAllAppFeedback(forceRefresh = false) {
    const now = Date.now();
    if (
        !forceRefresh &&
        appFeedbackCache.timestamp > 0 &&
        now - appFeedbackCache.timestamp < APP_FEEDBACK_CACHE_TTL_MS
    ) {
        return { items: appFeedbackCache.items, cached: true };
    }

    const neonItems = [];
    if (process.env.NEON_ORG_ID && process.env.NEON_API_KEY) {
        try {
            const rows = await fetchPaginatedNeonSearch(
                '/activities/search',
                [{ field: 'Activity Subject', operator: 'CONTAIN', value: 'App Feedback' }],
                [
                    'Activity ID',
                    'Activity Subject',
                    'Activity Start Date',
                    'Activity Status',
                    'Activity Priority',
                    'Activity Contact Account ID',
                    'Account Name',
                    'Activity Note'
                ],
                { pageSize: 100, maxPages: 5, delayMs: 150 }
            );

            for (const row of rows) {
                const subj = String(row['Activity Subject'] || '').trim().toLowerCase();
                if (!subj.startsWith('app feedback')) continue;
                neonItems.push(parseFeedbackActivityRow(row));
            }
        } catch (err) {
            console.warn('⚠️ [App Feedback API] Neon search failed:', err.message);
        }
    }

    const fallbackItems = loadFallbackFeedbackItems();
    const byId = new Map();
    for (const item of fallbackItems) {
        if (item && item.id) byId.set(String(item.id), item);
    }
    for (const item of neonItems) {
        if (item && item.id) byId.set(String(item.id), item);
    }

    const merged = Array.from(byId.values()).sort((a, b) => {
        const ta = new Date(a.createdAt || 0).getTime() || 0;
        const tb = new Date(b.createdAt || 0).getTime() || 0;
        if (tb !== ta) return tb - ta;
        return Number(b.id || 0) - Number(a.id || 0);
    });

    appFeedbackCache = {
        timestamp: Date.now(),
        items: merged
    };
    return { items: merged, cached: false };
}

app.get('/api/feedback', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const forceRefresh = req.query.refresh === 'true';
        const { items, cached } = await fetchAllAppFeedback(forceRefresh);
        const openCount = items.filter((i) => i.status === 'open' || i.status === 'in_progress').length;
        res.json({
            success: true,
            cached,
            totalCount: items.length,
            openCount,
            items
        });
    } catch (err) {
        console.error('❌ [App Feedback API] GET /api/feedback error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/feedback', async (req, res) => {
    try {
        const body = req.body || {};
        const type = normalizeFeedbackType(body.type);
        const title = String(body.title || '').trim().slice(0, 120);
        const description = String(body.description || '').trim().slice(0, 3000);

        if (!title) {
            return res.status(400).json({ success: false, error: 'Please provide a short title.' });
        }
        if (!description) {
            return res.status(400).json({ success: false, error: 'Please provide details about the issue or idea.' });
        }

        const nowIso = new Date().toISOString();
        const todayISO = getLocalDateString();
        const rawAccId = String(body.submitterAccountId || '').trim();
        const numericSubmitterId = /^\d+$/.test(rawAccId) ? rawAccId : '';

        const meta = {
            type,
            status: 'open',
            title,
            pageUrl: String(body.pageUrl || '').trim().slice(0, 300),
            appVersion: String(body.appVersion || '').trim().slice(0, 40),
            submitterAccountId: rawAccId.slice(0, 60),
            submitterName: String(body.submitterName || '').trim().slice(0, 100) || (numericSubmitterId ? `Account #${numericSubmitterId}` : 'Guest'),
            submitterEmail: String(body.submitterEmail || '').trim().slice(0, 120),
            userAgent: String(body.userAgent || '').trim().slice(0, 240),
            createdAt: nowIso,
            updatedAt: nowIso,
            devNotes: ''
        };

        const typeTag = type === 'idea' ? 'Idea' : 'Bug';
        const subject = `App Feedback [${typeTag}]: ${title}`.slice(0, 100);
        const fullNote = buildFeedbackNoteText(meta, description);

        let createdId = null;
        let storedInNeon = false;

        if (process.env.NEON_ORG_ID && process.env.NEON_API_KEY) {
            const apiBase = getNeonApiUrl();
            const basePayload = {
                subject,
                status: { id: '1' }, // Not Started / Open
                priority: type === 'bug' ? 'High' : 'Normal',
                activityDates: {
                    startDate: todayISO,
                    timeZone: { id: '82' }
                },
                note: fullNote
            };
            if (numericSubmitterId) {
                basePayload.clientAccount = [{ accountId: numericSubmitterId }];
            }

            let actRes = await neonFetchWithRetry(`${apiBase}/activities`, {
                method: 'POST',
                body: JSON.stringify(basePayload)
            });

            // Retry with fallback account or Completed status if Neon rejects guest activity or status id
            if (!actRes.ok && actRes.status === 400) {
                const retryPayload = { ...basePayload };
                if (!retryPayload.clientAccount) {
                    const fallbackId = await resolveFallbackFeedbackAccountId();
                    if (fallbackId) {
                        retryPayload.clientAccount = [{ accountId: fallbackId }];
                    }
                }
                actRes = await neonFetchWithRetry(`${apiBase}/activities`, {
                    method: 'POST',
                    body: JSON.stringify(retryPayload)
                });
                if (!actRes.ok && actRes.status === 400) {
                    retryPayload.status = { id: '4' };
                    actRes = await neonFetchWithRetry(`${apiBase}/activities`, {
                        method: 'POST',
                        body: JSON.stringify(retryPayload)
                    });
                }
            }

            if (actRes.ok) {
                const data = await actRes.json();
                createdId = String(data.id || '').trim() || null;
                storedInNeon = Boolean(createdId);
            } else {
                const errText = await actRes.text();
                console.warn(`⚠️ [App Feedback API] Neon POST /activities failed (HTTP ${actRes.status}): ${errText}`);
            }
        }

        const item = {
            id: createdId || `local_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            source: storedInNeon ? 'neon' : 'local',
            ...meta,
            description
        };

        if (!storedInNeon) {
            const fallbackItems = loadFallbackFeedbackItems();
            fallbackItems.unshift(item);
            saveFallbackFeedbackItems(fallbackItems);
        }

        // Immediately prepend to cache
        appFeedbackCache.items = [item, ...appFeedbackCache.items.filter((i) => i.id !== item.id)];
        if (!appFeedbackCache.timestamp) appFeedbackCache.timestamp = Date.now();

        console.log(`✅ [App Feedback API] Logged ${typeTag} "${title}" (ID: ${item.id}, neon=${storedInNeon})`);
        res.json({ success: true, storedInNeon, item });
    } catch (err) {
        console.error('❌ [App Feedback API] POST /api/feedback error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.patch('/api/feedback/:activityId', async (req, res) => {
    try {
        const activityId = String(req.params.activityId || '').trim();
        if (!activityId) {
            return res.status(400).json({ success: false, error: 'activityId is required.' });
        }

        const { status, devNotes } = req.body || {};
        const nowIso = new Date().toISOString();

        // Handle local-fallback items
        if (activityId.startsWith('local_')) {
            const fallbackItems = loadFallbackFeedbackItems();
            const idx = fallbackItems.findIndex((i) => i.id === activityId);
            if (idx < 0) {
                return res.status(404).json({ success: false, error: 'Feedback item not found.' });
            }
            const updated = {
                ...fallbackItems[idx],
                ...(status !== undefined ? { status: normalizeFeedbackStatus(status) } : {}),
                ...(devNotes !== undefined ? { devNotes: String(devNotes || '').trim().slice(0, 2000) } : {}),
                updatedAt: nowIso
            };
            fallbackItems[idx] = updated;
            saveFallbackFeedbackItems(fallbackItems);
            appFeedbackCache.items = appFeedbackCache.items.map((i) => (i.id === activityId ? updated : i));
            return res.json({ success: true, item: updated });
        }

        const apiBase = getNeonApiUrl();
        const getRes = await neonFetchWithRetry(`${apiBase}/activities/${encodeURIComponent(activityId)}`, {
            method: 'GET'
        });
        if (!getRes.ok) {
            const errText = await getRes.text();
            return res.status(getRes.status).json({
                success: false,
                error: `Failed to fetch feedback activity #${activityId}: ${errText}`
            });
        }

        const existingAct = await getRes.json();
        const parsedItem = parseFeedbackActivityRow({
            id: existingAct.id || activityId,
            subject: existingAct.subject,
            note: existingAct.note,
            activityDates: existingAct.activityDates,
            status: existingAct.status
        });

        const nextStatus = status !== undefined ? normalizeFeedbackStatus(status) : parsedItem.status;
        const nextDevNotes =
            devNotes !== undefined ? String(devNotes || '').trim().slice(0, 2000) : parsedItem.devNotes;

        const nextMeta = {
            ...parsedItem,
            status: nextStatus,
            devNotes: nextDevNotes,
            updatedAt: nowIso
        };

        const nextNote = buildFeedbackNoteText(nextMeta, parsedItem.description);
        const putPayload = {
            ...existingAct,
            id: existingAct.id || activityId,
            status: { id: feedbackStatusToNeonStatusId(nextStatus) },
            note: nextNote
        };

        let putRes = await neonFetchWithRetry(`${apiBase}/activities/${encodeURIComponent(activityId)}`, {
            method: 'PUT',
            body: JSON.stringify(putPayload)
        });

        // Fallback if Neon org doesn't accept status id '2' or '3'
        if (!putRes.ok && putRes.status === 400) {
            putPayload.status = { id: nextStatus === 'resolved' ? '4' : '1' };
            putRes = await neonFetchWithRetry(`${apiBase}/activities/${encodeURIComponent(activityId)}`, {
                method: 'PUT',
                body: JSON.stringify(putPayload)
            });
        }

        if (!putRes.ok) {
            const errText = await putRes.text();
            return res.status(putRes.status).json({
                success: false,
                error: `Failed to update feedback activity #${activityId}: ${errText}`
            });
        }

        const updatedItem = {
            ...parsedItem,
            status: nextStatus,
            devNotes: nextDevNotes,
            updatedAt: nowIso
        };

        appFeedbackCache.items = appFeedbackCache.items.map((i) =>
            String(i.id) === String(activityId) ? updatedItem : i
        );

        console.log(`✅ [App Feedback API] Updated #${activityId} -> status=${nextStatus}`);
        res.json({ success: true, item: updatedItem });
    } catch (err) {
        console.error('❌ [App Feedback API] PATCH /api/feedback/:activityId error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================================
// Staff Account Creation & Buddy Bucks Reward System APIs
// ============================================================================

app.post('/api/staff/accounts/create', async (req, res) => {
    try {
        if (!process.env.NEON_ORG_ID || !process.env.NEON_API_KEY) {
            return res.status(500).json({ success: false, error: 'Neon API credentials are not configured.' });
        }

        const {
            firstName,
            lastName,
            preferredName,
            genderCode,
            email,
            phone,
            verified,
            minor,
            pointOfContact,
            funnelStage,
            interests,
            specialInterests,
            tapCard,
            staffNotes,
            initialBuddyBucks,
            logTourActivity,
            tourActivitySubject,
            tourActivityNote,
            staffName,
            staffSystemUserId
        } = req.body || {};

        const cleanFirst = String(firstName || '').trim();
        const cleanLast = String(lastName || '').trim();
        const cleanPref = String(preferredName || '').trim();
        const cleanEmail = String(email || '').trim();
        const cleanPhone = String(phone || '').trim();
        const cleanTapCard = String(tapCard || '').trim();
        const cleanStaffNotes = String(staffNotes || '').trim();
        const cleanGenderCode = String(genderCode || '').trim();
        const cleanStaffName = String(staffName || '').trim();
        const cleanStaffUserId = staffSystemUserId ? String(staffSystemUserId).trim() : '';

        if (!cleanFirst || !cleanLast) {
            return res.status(400).json({
                success: false,
                error: 'First name and last name are required to create a participant account.'
            });
        }

        const apiBase = getNeonApiUrl();
        const todayISO = getLocalDateString();
        let meta = await getRetentionFieldMeta(false);

        const normVerified = normalizeVerified(verified || 'Known');
        const normMinor = normalizeMinorStatus(minor || '');
        const normFunnel = normalizeFunnelStage(funnelStage || '');
        const rawPointOfContact = String(pointOfContact || '').trim();
        let normPointOfContact = '';
        if (rawPointOfContact) {
            if (!meta.pointOfContact || !meta.pointOfContact.optionsByName[rawPointOfContact.toLowerCase()]) {
                meta = await getRetentionFieldMeta(true);
            }
            const matchedPoc = meta.pointOfContact?.optionsByName?.[rawPointOfContact.toLowerCase()];
            if (matchedPoc) {
                normPointOfContact = matchedPoc.name;
            }
        }
        const starterBucks =
            initialBuddyBucks !== undefined && initialBuddyBucks !== null && !isNaN(Number(initialBuddyBucks))
                ? Math.max(0, Math.min(999999, Math.round(Number(initialBuddyBucks))))
                : 50;

        // Build Neon One Account Custom Fields
        const accountCustomFields = [];
        const addSingleOptionField = (fieldMeta, targetName) => {
            if (!fieldMeta || !targetName) return;
            const opt = fieldMeta.optionsByName[targetName.toLowerCase()];
            if (opt) {
                accountCustomFields.push({
                    id: String(fieldMeta.id),
                    optionValues: [{ id: String(opt.id), name: opt.name }]
                });
            }
        };

        if (normVerified) addSingleOptionField(meta.verified, normVerified);
        if (normMinor) addSingleOptionField(meta.minor, normMinor);
        if (normPointOfContact) addSingleOptionField(meta.pointOfContact, normPointOfContact);
        if (normFunnel) addSingleOptionField(meta.funnelStage, normFunnel);

        const cleanInterests = Array.isArray(interests)
            ? interests.map((s) => String(s || '').trim()).filter(Boolean)
            : [];
        if (cleanInterests.length > 0 && meta.interests) {
            const matchedOpts = cleanInterests
                .map((name) => meta.interests.optionsByName[name.toLowerCase()])
                .filter(Boolean)
                .map((opt) => ({ id: String(opt.id), name: opt.name }));
            if (matchedOpts.length > 0) {
                accountCustomFields.push({
                    id: String(meta.interests.id),
                    optionValues: matchedOpts
                });
            }
        }

        const cleanSpecialInterests = Array.isArray(specialInterests)
            ? specialInterests.map((s) => String(s || '').trim()).filter(Boolean)
            : [];
        if (cleanSpecialInterests.length > 0 && meta.specialInterests) {
            const matchedOpts = cleanSpecialInterests
                .map((name) => meta.specialInterests.optionsByName[name.toLowerCase()])
                .filter(Boolean)
                .map((opt) => ({ id: String(opt.id), name: opt.name }));
            if (matchedOpts.length > 0) {
                accountCustomFields.push({
                    id: String(meta.specialInterests.id),
                    optionValues: matchedOpts
                });
            }
        }

        if (cleanStaffNotes && meta.staffNotes) {
            accountCustomFields.push({
                id: String(meta.staffNotes.id),
                value: cleanStaffNotes
            });
        }
        if (cleanTapCard && meta.tapCard) {
            accountCustomFields.push({
                id: String(meta.tapCard.id),
                value: cleanTapCard
            });
        }
        const buddyBucksFieldId = meta.buddyBucks?.id || '121';
        accountCustomFields.push({
            id: String(buddyBucksFieldId),
            value: String(starterBucks)
        });

        // Build Neon One Individual Account payload
        const primaryContact = {
            firstName: cleanFirst,
            lastName: cleanLast
        };
        if (cleanPref) primaryContact.preferredName = cleanPref;
        if (cleanEmail) primaryContact.email1 = cleanEmail;
        if (cleanGenderCode) primaryContact.gender = { code: cleanGenderCode };
        if (cleanPhone) {
            primaryContact.addresses = [
                {
                    phone1: cleanPhone,
                    phone1Type: 'Mobile',
                    isPrimaryAddress: true
                }
            ];
        }

        const individualAccount = {
            primaryContact,
            sendSystemEmail: false,
            accountCustomFields
        };
        if (cleanPhone) {
            individualAccount.smsNumber = cleanPhone;
        }

        let createRes = await neonFetchWithRetry(`${apiBase}/accounts`, {
            method: 'POST',
            body: JSON.stringify({ individualAccount })
        });

        // Graceful fallback if Neon rejects smsNumber or gender code formatting
        if (!createRes.ok && createRes.status === 400) {
            const retryAccount = {
                ...individualAccount,
                primaryContact: { ...primaryContact }
            };
            delete retryAccount.smsNumber;
            delete retryAccount.primaryContact.gender;
            createRes = await neonFetchWithRetry(`${apiBase}/accounts`, {
                method: 'POST',
                body: JSON.stringify({ individualAccount: retryAccount })
            });
        }

        const createText = await createRes.text();
        let createData = null;
        try {
            createData = JSON.parse(createText);
        } catch (_) {}

        if (!createRes.ok) {
            return res.status(createRes.status).json({
                success: false,
                error: createData?.message || createData?.error || createText || `Neon One rejected account creation (HTTP ${createRes.status}).`
            });
        }

        const createdAccountId = String(createData?.id || createData?.accountId || '').trim();
        if (!createdAccountId) {
            return res.status(500).json({
                success: false,
                error: 'Neon One created the account, but did not return an Account ID.'
            });
        }

        // Optionally log a Neon One Tour / Intake Activity attached to the new account & staff member
        let activityId = null;
        let createdActivityRecord = null;
        let createdCheckInRecord = null;
        const shouldLogActivity = logTourActivity !== false;
        const cleanActivitySubject = String(tourActivitySubject || 'Makerspace Tour & Account Created').trim();

        if (shouldLogActivity && cleanActivitySubject) {
            const noteParts = [];
            if (tourActivityNote && String(tourActivityNote).trim()) {
                noteParts.push(String(tourActivityNote).trim());
            } else if (cleanStaffNotes) {
                noteParts.push(cleanStaffNotes);
            } else {
                noteParts.push('Account created in Staff Operations Hub.');
            }
            if (cleanStaffName) {
                noteParts.push(`Staff: ${cleanStaffName}`);
            }
            const fullNote = noteParts.join(' | ');

            const actPayload = {
                subject: cleanActivitySubject,
                status: { id: '4' }, // Completed
                priority: 'Normal',
                solicitationMethod: { id: '9' }, // In Person
                activityDates: {
                    startDate: todayISO,
                    timeZone: { id: '82' }
                },
                clientAccount: [{ accountId: createdAccountId }],
                note: fullNote
            };
            if (cleanStaffUserId) {
                actPayload.systemUserId = [cleanStaffUserId];
            }

            let actRes = await neonFetchWithRetry(`${apiBase}/activities`, {
                method: 'POST',
                body: JSON.stringify(actPayload)
            });

            if (!actRes.ok && actRes.status === 400) {
                const fallbackAct = { ...actPayload };
                delete fallbackAct.solicitationMethod;
                actRes = await neonFetchWithRetry(`${apiBase}/activities`, {
                    method: 'POST',
                    body: JSON.stringify(fallbackAct)
                });
            }

            if (actRes.ok) {
                const actData = await actRes.json().catch(() => ({}));
                activityId = actData?.id ? String(actData.id) : null;
                const classified = classifyCheckInActivity({ subject: cleanActivitySubject });
                if (classified.isCheckIn) {
                    createdCheckInRecord = {
                        activityId: activityId || '',
                        date: todayISO,
                        dateFormatted: formatISOToMMDDYY(todayISO),
                        subject: cleanActivitySubject,
                        type: classified.kind
                    };
                } else {
                    createdActivityRecord = {
                        activityId: activityId || '',
                        date: todayISO,
                        dateFormatted: formatISOToMMDDYY(todayISO),
                        subject: cleanActivitySubject,
                        note: fullNote,
                        method: 'In Person',
                        status: 'Completed',
                        staffName: cleanStaffName
                    };
                }
            } else {
                console.warn(`⚠️ [Staff Accounts API] Account #${createdAccountId} created, but tour activity failed: HTTP ${actRes.status}`);
            }
        }

        const displayName = `${cleanPref || cleanFirst} ${cleanLast}`.trim();
        const newRecord = {
            accountId: createdAccountId,
            firstName: cleanFirst,
            lastName: cleanLast,
            preferredName: cleanPref,
            name: displayName,
            email: cleanEmail,
            phone: cleanPhone,
            membershipStatus: '',
            verified: normVerified === 'Known' ? 'Known' : 'Unknown',
            verifiedRaw: normVerified,
            funnelStage: normFunnel,
            leadStatus: '',
            outreachCooldownUntil: null,
            photoAlbumUrl: '',
            staffNotes: cleanStaffNotes,
            pinnedNote: '',
            minor: normMinor,
            pointOfContact: normPointOfContact,
            specialInterests: cleanSpecialInterests,
            interests: cleanInterests,
            customInterests: '',
            tapCard: cleanTapCard,
            buddyBucks: starterBucks,
            buddyBubble: { buddies: [], customBubbles: [] },
            secretBubble: [],
            allCheckIns: createdCheckInRecord ? [createdCheckInRecord] : [],
            lastCheckInSubject: createdCheckInRecord?.subject || '',
            lastCheckInType: createdCheckInRecord?.type || null,
            lastActivityDate: createdActivityRecord?.date || null,
            lastActivitySubject: createdActivityRecord?.subject || '',
            recentActivities: createdActivityRecord ? [createdActivityRecord] : [],
            outreachAttemptsCount: 0,
            lastOutreachDate: null,
            lastOutreachSubject: '',
            lastOutreachNote: '',
            lastOutreachChannel: '',
            recentOutreach: []
        };

        recomputeRecord(newRecord, todayISO);

        let updatedSummary = null;
        if (retentionReportsCache.recordsById) {
            retentionReportsCache.recordsById.set(createdAccountId, newRecord);
            retentionReportsCache.summary = summarizeRetentionRecords(retentionReportsCache.recordsById);
            updatedSummary = retentionReportsCache.summary;
        }

        if (normFunnel) {
            logFunnelStageChangeActivity({
                accountId: createdAccountId,
                memberName: displayName,
                fromStage: '',
                toStage: normFunnel,
                staffName: cleanStaffName,
                staffUserId: cleanStaffUserId,
                source: 'New Participant Intake'
            }).catch((err) => {
                console.warn(`⚠️ [Highlights API] Failed logging intake funnel stage for #${createdAccountId}:`, err.message);
            });
        }

        console.log(
            `✅ [Staff Accounts API] Created Neon account #${createdAccountId} (${displayName})` +
            `${activityId ? ` + Activity #${activityId}` : ''}`
        );

        res.json({
            success: true,
            accountId: createdAccountId,
            activityId,
            participant: toClientParticipant(newRecord),
            summary: updatedSummary
        });
    } catch (err) {
        console.error('❌ [Staff Accounts API] POST /api/staff/accounts/create error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/staff/buddy-bucks/reward', async (req, res) => {
    try {
        if (!process.env.NEON_ORG_ID || !process.env.NEON_API_KEY) {
            return res.status(500).json({ success: false, error: 'Neon API credentials are not configured.' });
        }

        const {
            accountId,
            amount,
            eventCategory,
            reason,
            staffName,
            staffSystemUserId
        } = req.body || {};

        const cleanAccountId = String(accountId || '').trim();
        const cleanAmount = Math.round(Number(amount));
        const cleanCategory = String(eventCategory || '').trim();
        const cleanReason = String(reason || '').trim();
        const cleanStaffName = String(staffName || '').trim();
        const cleanStaffUserId = staffSystemUserId ? String(staffSystemUserId).trim() : '';

        if (!cleanAccountId) {
            return res.status(400).json({ success: false, error: 'Account ID is required.' });
        }
        if (!Number.isFinite(cleanAmount) || cleanAmount <= 0 || cleanAmount > 10000) {
            return res.status(400).json({
                success: false,
                error: 'Buddy Bucks reward amount must be between 1 and 10,000.'
            });
        }
        if (!cleanCategory && !cleanReason) {
            return res.status(400).json({
                success: false,
                error: 'Please enter a reason or event for this Buddy Bucks reward.'
            });
        }

        const apiBase = getNeonApiUrl();
        const todayISO = getLocalDateString();
        const meta = await getRetentionFieldMeta(false);
        const buddyBucksFieldId = String(meta.buddyBucks?.id || '121');

        // 1. Fetch live Neon account to read accurate current Buddy Bucks balance
        const accRes = await neonFetchWithRetry(`${apiBase}/accounts/${encodeURIComponent(cleanAccountId)}`, {
            method: 'GET'
        });
        if (!accRes.ok) {
            const errText = await accRes.text();
            return res.status(accRes.status).json({
                success: false,
                error: `Failed to fetch Neon account #${cleanAccountId}: ${errText}`
            });
        }
        const accData = await accRes.json();
        const ind = accData?.individualAccount || accData?.companyAccount || {};
        const customFields = Array.isArray(ind.accountCustomFields) ? ind.accountCustomFields : [];
        const bbField = customFields.find(
            (cf) =>
                String(cf.id) === buddyBucksFieldId ||
                String(cf.name || '').trim().toLowerCase() === 'buddy bucks'
        );

        let previousBalance = 50; // Preserve 50 BB starter grant if account hasn't initialized Field 121 yet
        let usedStarterBalance = true;
        if (bbField && bbField.value !== undefined && bbField.value !== null && String(bbField.value).trim() !== '') {
            const parsed = parseInt(String(bbField.value).replace(/[^0-9-]/g, ''), 10);
            if (!isNaN(parsed) && parsed >= 0 && parsed < 1000000) {
                previousBalance = parsed;
                usedStarterBalance = false;
            }
        }

        const newBalance = Math.max(0, Math.min(999999, previousBalance + cleanAmount));

        // 2. Patch Buddy Bucks (Field 121) in Neon One
        const patchRes = await neonFetchWithRetry(`${apiBase}/accounts/${encodeURIComponent(cleanAccountId)}`, {
            method: 'PATCH',
            body: JSON.stringify({
                individualAccount: {
                    accountCustomFields: [
                        {
                            id: buddyBucksFieldId,
                            value: String(newBalance)
                        }
                    ]
                }
            })
        });

        if (!patchRes.ok) {
            const errText = await patchRes.text();
            return res.status(patchRes.status).json({
                success: false,
                error: `Failed to update Buddy Bucks in Neon One: ${errText}`
            });
        }

        // 3. Create permanent Neon One Activity attached to BOTH the participant account & staff member
        const eventSummary = cleanCategory || cleanReason.slice(0, 60);
        const activitySubject = `Buddy Bucks Reward (+${cleanAmount} BB): ${eventSummary}`;
        const noteParts = [
            `Awarded +${cleanAmount} Buddy Bucks (Balance: ${previousBalance} -> ${newBalance} BB${usedStarterBalance ? ', included 50 BB starter' : ''})`
        ];
        if (cleanCategory) {
            noteParts.push(`Event: ${cleanCategory}`);
        }
        if (cleanReason) {
            noteParts.push(`Details: ${cleanReason}`);
        }
        if (cleanStaffName) {
            noteParts.push(`Awarded by: ${cleanStaffName}`);
        }
        const fullNote = noteParts.join(' | ');

        const activityPayload = {
            subject: activitySubject,
            status: { id: '4' }, // Completed
            priority: 'Normal',
            solicitationMethod: { id: '9' }, // In Person
            activityDates: {
                startDate: todayISO,
                timeZone: { id: '82' }
            },
            clientAccount: [{ accountId: cleanAccountId }],
            note: fullNote
        };
        if (cleanStaffUserId) {
            activityPayload.systemUserId = [cleanStaffUserId];
        }

        let actRes = await neonFetchWithRetry(`${apiBase}/activities`, {
            method: 'POST',
            body: JSON.stringify(activityPayload)
        });

        if (!actRes.ok && actRes.status === 400) {
            const fallbackPayload = { ...activityPayload };
            delete fallbackPayload.solicitationMethod;
            actRes = await neonFetchWithRetry(`${apiBase}/activities`, {
                method: 'POST',
                body: JSON.stringify(fallbackPayload)
            });
        }

        let activityId = null;
        let activityLogged = false;
        let createdActivityRecord = null;
        if (actRes.ok) {
            const actData = await actRes.json().catch(() => ({}));
            activityId = actData?.id ? String(actData.id) : null;
            activityLogged = true;
            createdActivityRecord = {
                activityId: activityId || '',
                date: todayISO,
                dateFormatted: formatISOToMMDDYY(todayISO),
                subject: activitySubject,
                note: fullNote,
                method: 'In Person',
                status: 'Completed',
                staffName: cleanStaffName
            };
        } else {
            const actErr = await actRes.text().catch(() => '');
            console.warn(
                `⚠️ [Buddy Bucks API] Updated #${cleanAccountId} to ${newBalance} BB, but activity log failed: HTTP ${actRes.status} - ${actErr}`
            );
        }

        // 4. Update in-memory retentionReportsCache immediately so Contacts UI updates live
        let updatedParticipant = null;
        let updatedSummary = null;
        const cachedRec = retentionReportsCache.recordsById?.get(cleanAccountId);
        if (cachedRec) {
            cachedRec.buddyBucks = newBalance;
            if (createdActivityRecord) {
                cachedRec.recentActivities = [
                    createdActivityRecord,
                    ...(cachedRec.recentActivities || [])
                ];
                cachedRec.lastActivityDate = createdActivityRecord.date;
                cachedRec.lastActivitySubject = createdActivityRecord.subject;
            }
            updatedParticipant = toClientParticipant(cachedRec);
            updatedSummary = retentionReportsCache.summary;
        }

        console.log(
            `🪙 [Buddy Bucks API] Awarded +${cleanAmount} BB to #${cleanAccountId} (${previousBalance} -> ${newBalance} BB)` +
            `${activityId ? ` | Activity #${activityId}` : ''} | Staff=${cleanStaffName || cleanStaffUserId || 'N/A'}`
        );

        res.json({
            success: true,
            accountId: cleanAccountId,
            amountAwarded: cleanAmount,
            previousBalance,
            newBalance,
            usedStarterBalance,
            activityId,
            activityLogged,
            activitySubject,
            participant: updatedParticipant,
            summary: updatedSummary
        });
    } catch (err) {
        console.error('❌ [Buddy Bucks API] POST /api/staff/buddy-bucks/reward error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================================
// Private SM Stats Community Rankings API (15-Minute Cached, Anonymous Per-User)
// ============================================================================
const MEMBER_STATS_RANKINGS_CACHE_TTL_MS = 15 * 60 * 1000;
const STORE_CAMPAIGN_ID_RANKINGS = '1';
const VOLUNTEER_HOURS_FIELD_ID_RANKINGS = 125;

let memberStatsRankingsCache = {
    timestamp: 0,
    year: 0,
    referenceDate: '',
    thisYear: {
        amountDonated: new Map(),
        eventsAttended: new Map(),
        spaceVisits: new Map(),
        clubCheckInsTotal: new Map(),
        clubs: new Map() // clubId -> Map<accountId, count>
    },
    allTime: {
        amountDonated: new Map(),
        eventsAttended: new Map(),
        spaceVisits: new Map(),
        clubCheckInsTotal: new Map(),
        clubs: new Map() // clubId -> Map<accountId, count>
    },
    clubDisplayNames: new Map(), // clubId -> displayName
    volunteerHours: new Map()
};
let memberStatsRankingsBuildInFlight = null;

function isStoreDonationSearchRow(row) {
    if (!row) return true;
    const campId = String(row['Campaign ID'] || '').trim();
    const campName = String(row['Campaign Name'] || '').trim().toLowerCase();
    const originCategory = String(row['Origin Category'] || '').trim().toLowerCase();
    const originDetail = String(row['Origin Detail'] || '').trim().toLowerCase();

    const hasSpecificPhilanthropicCampaign = Boolean(
        campId &&
        campId !== '1' &&
        campId !== STORE_CAMPAIGN_ID_RANKINGS &&
        campName !== 'store' &&
        !campName.includes('store') &&
        !campName.includes('snack shack')
    );

    return (
        !hasSpecificPhilanthropicCampaign ||
        campId === '1' ||
        campId === STORE_CAMPAIGN_ID_RANKINGS ||
        campName === 'store' ||
        campName.includes('store') ||
        campName.includes('snack shack') ||
        campName.includes('wallet') ||
        campName.includes('tab') ||
        originCategory === 'store order form' ||
        originCategory.includes('store') ||
        originCategory.includes('snack shack') ||
        originDetail.includes('store') ||
        originDetail.includes('snack shack')
    );
}

function computeStatRankingBadge(valuesMap, targetAccountId, liveOverrideValue) {
    const cleanId = String(targetAccountId || '').trim();
    const cachedVal = valuesMap ? (Number(valuesMap.get(cleanId)) || 0) : 0;
    const hasOverride =
        liveOverrideValue !== undefined &&
        liveOverrideValue !== null &&
        Number.isFinite(Number(liveOverrideValue));
    const myVal = hasOverride ? Number(liveOverrideValue) : cachedVal;

    if (myVal <= 0) return null;

    let strictlyGreater = 0;
    let totalParticipants = 0;
    let sawSelfInPool = false;

    if (valuesMap) {
        for (const [accId, rawV] of valuesMap.entries()) {
            const v = Number(rawV) || 0;
            if (String(accId) === cleanId) {
                sawSelfInPool = true;
                totalParticipants++;
                continue;
            }
            if (v > 0) {
                totalParticipants++;
                if (v > myVal) strictlyGreater++;
            }
        }
    }

    if (!sawSelfInPool) {
        totalParticipants++;
    }

    // Require at least 4 active participants in a category before awarding a ranking badge
    if (totalParticipants < 4) return null;

    const rank = 1 + strictlyGreater;
    const percentile = Math.max(1, Math.min(100, Math.ceil((rank / totalParticipants) * 100)));

    // Top 1-10 (must also be at least in the top half of participants so small pools stay meaningful)
    if (rank <= 10 && rank <= Math.ceil(totalParticipants * 0.5)) {
        const tier = rank === 1 ? 'top1' : rank <= 3 ? 'top3' : 'top10';
        const label = rank === 1 ? '#1' : `Top ${rank}`;
        return {
            rank,
            totalParticipants,
            percentile,
            tier,
            label
        };
    }

    // Top 25% or better
    if (percentile <= 25) {
        return {
            rank,
            totalParticipants,
            percentile,
            tier: 'top25pct',
            label: `Top ${percentile}%`
        };
    }

    return null;
}

async function buildMemberStatsRankingsCache(forceRefresh = false) {
    const startTime = Date.now();
    const todayISO = getLocalDateString();
    const currentYear = parseInt(todayISO.slice(0, 4), 10) || new Date().getFullYear();
    const yearPrefix = `${currentYear}-`;

    // 1. Reuse in-memory retentionReportsCache for Space Visits, Club Check-Ins & Per-Club counts
    const retentionFresh =
        !forceRefresh &&
        retentionReportsCache.timestamp > 0 &&
        (Date.now() - retentionReportsCache.timestamp < RETENTION_REPORTS_CACHE_TTL_MS);

    let retentionData;
    if (retentionFresh) {
        retentionData = retentionReportsCache;
    } else {
        if (!retentionBuildInFlight) {
            retentionBuildInFlight = buildRetentionReportsCache(false).finally(() => {
                retentionBuildInFlight = null;
            });
        }
        retentionData = await retentionBuildInFlight;
    }

    const thisYear = {
        amountDonated: new Map(),
        eventsAttended: new Map(),
        spaceVisits: new Map(),
        clubCheckInsTotal: new Map(),
        clubs: new Map()
    };
    const allTime = {
        amountDonated: new Map(),
        eventsAttended: new Map(),
        spaceVisits: new Map(),
        clubCheckInsTotal: new Map(),
        clubs: new Map()
    };
    const clubDisplayNames = new Map();
    const volunteerHours = new Map();

    const bumpClubMap = (clubsContainer, clubId, displayName, accountId) => {
        if (!clubsContainer.has(clubId)) {
            clubsContainer.set(clubId, new Map());
        }
        if (displayName && !clubDisplayNames.has(clubId)) {
            clubDisplayNames.set(clubId, displayName);
        }
        const m = clubsContainer.get(clubId);
        m.set(accountId, (m.get(accountId) || 0) + 1);
    };

    for (const [accountId, rec] of retentionData.recordsById.entries()) {
        const checkIns = Array.isArray(rec.allCheckIns) ? rec.allCheckIns : [];
        if (checkIns.length === 0) continue;

        const visitDatesAll = new Set();
        const visitDatesYear = new Set();
        const clubDateSeenAll = new Set();
        const clubDateSeenYear = new Set();
        let clubTotalAll = 0;
        let clubTotalYear = 0;

        for (const ci of checkIns) {
            const iso = parseFlexibleDateToISO(ci.date);
            if (!iso) continue;
            const inYear = iso.startsWith(yearPrefix);

            visitDatesAll.add(iso);
            if (inYear) visitDatesYear.add(iso);

            if (ci.type === 'club') {
                const info = normalizeClubInfo(ci.subject);
                if (!info) continue;
                const keyAll = `${info.key}:${iso}`;
                if (!clubDateSeenAll.has(keyAll)) {
                    clubDateSeenAll.add(keyAll);
                    clubTotalAll++;
                    bumpClubMap(allTime.clubs, info.key, info.displayName, accountId);
                }
                if (inYear) {
                    const keyYear = `${info.key}:${iso}`;
                    if (!clubDateSeenYear.has(keyYear)) {
                        clubDateSeenYear.add(keyYear);
                        clubTotalYear++;
                        bumpClubMap(thisYear.clubs, info.key, info.displayName, accountId);
                    }
                }
            }
        }

        if (visitDatesAll.size > 0) allTime.spaceVisits.set(accountId, visitDatesAll.size);
        if (visitDatesYear.size > 0) thisYear.spaceVisits.set(accountId, visitDatesYear.size);
        if (clubTotalAll > 0) allTime.clubCheckInsTotal.set(accountId, clubTotalAll);
        if (clubTotalYear > 0) thisYear.clubCheckInsTotal.set(accountId, clubTotalYear);
    }

    // 2. Fetch succeeded philanthropic donations across all accounts (excluding Store)
    try {
        const donationRows = await fetchPaginatedNeonSearch(
            '/donations/search',
            [{ field: 'Donation Status', operator: 'EQUAL', value: 'Succeeded' }],
            [
                'Account ID',
                'Donation Amount',
                'Donation Date',
                'Donation Status',
                'Campaign ID',
                'Campaign Name',
                'Origin Category',
                'Origin Detail'
            ],
            { pageSize: 200, maxPages: 25, delayMs: 220 }
        );

        for (const row of donationRows) {
            const accId = String(row['Account ID'] || '').trim();
            if (!accId) continue;
            if (isStoreDonationSearchRow(row)) continue;

            const amt = parseFloat(String(row['Donation Amount'] || '0').replace(/[^0-9.-]/g, ''));
            if (!Number.isFinite(amt) || amt <= 0) continue;

            allTime.amountDonated.set(
                accId,
                Math.round(((allTime.amountDonated.get(accId) || 0) + amt) * 100) / 100
            );

            const isoDate = parseFlexibleDateToISO(row['Donation Date']);
            if (isoDate && isoDate.startsWith(yearPrefix)) {
                thisYear.amountDonated.set(
                    accId,
                    Math.round(((thisYear.amountDonated.get(accId) || 0) + amt) * 100) / 100
                );
            }
        }
    } catch (err) {
        console.warn('⚠️ [SM Stats Rankings] Donation distribution fetch warning:', err.message);
    }

    // 3. Fetch Event Registration Counts & Volunteer Hours (Field 125) across Individual Accounts
    try {
        const accountStatRows = await fetchPaginatedNeonSearch(
            '/accounts/search',
            [{ field: 'Account Type', operator: 'EQUAL', value: 'Individual' }],
            [
                'Account ID',
                'All Time Event Registration Count',
                'Current Calendar Year Event Registration Count',
                VOLUNTEER_HOURS_FIELD_ID_RANKINGS
            ],
            { pageSize: 200, maxPages: 25, delayMs: 220 }
        );

        for (const row of accountStatRows) {
            const accId = String(row['Account ID'] || '').trim();
            if (!accId) continue;

            const evAll = parseInt(String(row['All Time Event Registration Count'] || '0'), 10);
            if (Number.isFinite(evAll) && evAll > 0) {
                allTime.eventsAttended.set(accId, evAll);
            }

            const evYear = parseInt(String(row['Current Calendar Year Event Registration Count'] || '0'), 10);
            if (Number.isFinite(evYear) && evYear > 0) {
                thisYear.eventsAttended.set(accId, evYear);
            }

            const rawVol =
                row['Volunteer Hours'] ??
                row[String(VOLUNTEER_HOURS_FIELD_ID_RANKINGS)] ??
                row[VOLUNTEER_HOURS_FIELD_ID_RANKINGS];
            if (rawVol !== undefined && rawVol !== null && String(rawVol).trim() !== '') {
                const hrs = parseFloat(String(rawVol).replace(/[^0-9.-]/g, ''));
                if (Number.isFinite(hrs) && hrs > 0) {
                    volunteerHours.set(accId, hrs);
                }
            }
        }
    } catch (err) {
        console.warn('⚠️ [SM Stats Rankings] Account event/volunteer distribution fetch warning:', err.message);
    }

    memberStatsRankingsCache = {
        timestamp: Date.now(),
        year: currentYear,
        referenceDate: todayISO,
        thisYear,
        allTime,
        clubDisplayNames,
        volunteerHours
    };

    const elapsedMs = Date.now() - startTime;
    console.log(
        `✅ [SM Stats Rankings] Built community rankings in ${elapsedMs}ms: ` +
        `Donors=${allTime.amountDonated.size}, EventGoers=${allTime.eventsAttended.size}, ` +
        `Visitors=${allTime.spaceVisits.size}, ClubVisitors=${allTime.clubCheckInsTotal.size}, ` +
        `Volunteers=${volunteerHours.size}`
    );

    return memberStatsRankingsCache;
}

async function handleMemberStatsRankingsRequest(req, res) {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const accountId = String(req.params.accountId || '').trim();
        if (!accountId) {
            return res.status(400).json({ success: false, error: 'Account ID is required.' });
        }

        const forceRefresh = req.query.refresh === 'true';
        const now = Date.now();
        let cacheData;

        if (
            !forceRefresh &&
            memberStatsRankingsCache.timestamp > 0 &&
            now - memberStatsRankingsCache.timestamp < MEMBER_STATS_RANKINGS_CACHE_TTL_MS
        ) {
            cacheData = memberStatsRankingsCache;
        } else {
            if (!memberStatsRankingsBuildInFlight) {
                memberStatsRankingsBuildInFlight = buildMemberStatsRankingsCache(forceRefresh).finally(() => {
                    memberStatsRankingsBuildInFlight = null;
                });
            }
            cacheData = await memberStatsRankingsBuildInFlight;
        }

        const overrides = (req.body && typeof req.body === 'object') ? req.body : {};

        const buildPeriodRankings = (periodCache, periodOverrides) => {
            const ov = (periodOverrides && typeof periodOverrides === 'object') ? periodOverrides : {};
            const clubOverrides = (ov.clubs && typeof ov.clubs === 'object') ? ov.clubs : {};

            const clubsRankings = {};
            const allClubIds = new Set([
                ...Array.from(periodCache.clubs.keys()),
                ...Object.keys(clubOverrides)
            ]);

            for (const clubId of allClubIds) {
                const clubMap = periodCache.clubs.get(clubId);
                const ovCount = clubOverrides[clubId];
                if (!clubMap && !(Number(ovCount) > 0)) continue;
                const badge = computeStatRankingBadge(clubMap, accountId, ovCount);
                if (badge) {
                    clubsRankings[clubId] = badge;
                }
            }

            return {
                amountDonated: computeStatRankingBadge(periodCache.amountDonated, accountId, ov.amountDonated),
                eventsAttended: computeStatRankingBadge(periodCache.eventsAttended, accountId, ov.eventsAttended),
                spaceVisits: computeStatRankingBadge(periodCache.spaceVisits, accountId, ov.spaceVisits),
                clubCheckInsTotal: computeStatRankingBadge(periodCache.clubCheckInsTotal, accountId, ov.clubCheckInsTotal),
                clubs: clubsRankings
            };
        };

        res.json({
            success: true,
            accountId,
            year: cacheData.year,
            referenceDate: cacheData.referenceDate,
            thisYear: buildPeriodRankings(cacheData.thisYear, overrides.thisYear),
            allTime: buildPeriodRankings(cacheData.allTime, overrides.allTime),
            volunteerHours: computeStatRankingBadge(cacheData.volunteerHours, accountId, overrides.volunteerHours)
        });
    } catch (err) {
        console.error('❌ [SM Stats Rankings] Error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
}

app.get('/api/member-stats/rankings/:accountId', handleMemberStatsRankingsRequest);
app.post('/api/member-stats/rankings/:accountId', handleMemberStatsRankingsRequest);

// Staff-Only Top 10 Leaderboard across all SM Stats categories
function buildTopEntriesFromMap(valuesMap, recordsById, limit = 10) {
    if (!valuesMap || valuesMap.size === 0) {
        return { totalParticipants: 0, entries: [] };
    }

    const positive = [];
    for (const [accId, rawVal] of valuesMap.entries()) {
        const value = Number(rawVal) || 0;
        if (value <= 0) continue;
        const rec = recordsById?.get(String(accId));
        const name = rec?.name || `Account #${accId}`;
        positive.push({
            accountId: String(accId),
            name,
            membershipStatus: rec?.membershipStatus || '',
            tapCard: rec?.tapCard || '',
            value
        });
    }

    positive.sort((a, b) => {
        if (b.value !== a.value) return b.value - a.value;
        return a.name.localeCompare(b.name);
    });

    const totalParticipants = positive.length;
    const entries = [];
    let prevVal = null;
    let currentRank = 0;

    for (let i = 0; i < positive.length; i++) {
        const item = positive[i];
        if (prevVal === null || item.value < prevVal) {
            currentRank = i + 1;
            prevVal = item.value;
        }
        // Keep strictly top `limit` ranks (include exact ties at #10 up to limit + 5)
        if (currentRank > limit || entries.length >= limit + 5) break;
        entries.push({
            rank: currentRank,
            accountId: item.accountId,
            name: item.name,
            membershipStatus: item.membershipStatus,
            tapCard: item.tapCard,
            value: item.value
        });
    }

    return { totalParticipants, entries };
}

app.get('/api/staff/member-stats/leaderboard', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const forceRefresh = req.query.refresh === 'true';
        const parsedLimit = parseInt(String(req.query.limit || '10'), 10);
        const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(25, parsedLimit)) : 10;

        const now = Date.now();
        let cacheData;
        if (
            !forceRefresh &&
            memberStatsRankingsCache.timestamp > 0 &&
            now - memberStatsRankingsCache.timestamp < MEMBER_STATS_RANKINGS_CACHE_TTL_MS
        ) {
            cacheData = memberStatsRankingsCache;
        } else {
            if (!memberStatsRankingsBuildInFlight) {
                memberStatsRankingsBuildInFlight = buildMemberStatsRankingsCache(forceRefresh).finally(() => {
                    memberStatsRankingsBuildInFlight = null;
                });
            }
            cacheData = await memberStatsRankingsBuildInFlight;
        }

        const recordsById = retentionReportsCache.recordsById;
        const displayNames = cacheData.clubDisplayNames || new Map();

        const buildPeriodLeaderboard = (periodCache) => {
            const clubs = [];
            for (const [clubId, clubMap] of periodCache.clubs.entries()) {
                const top = buildTopEntriesFromMap(clubMap, recordsById, limit);
                if (top.entries.length === 0) continue;
                const fallbackName = clubId
                    .split(' ')
                    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
                    .join(' ');
                clubs.push({
                    clubId,
                    clubName: displayNames.get(clubId) || fallbackName,
                    totalParticipants: top.totalParticipants,
                    entries: top.entries
                });
            }
            clubs.sort((a, b) => {
                if (b.totalParticipants !== a.totalParticipants) {
                    return b.totalParticipants - a.totalParticipants;
                }
                return a.clubName.localeCompare(b.clubName);
            });

            return {
                amountDonated: buildTopEntriesFromMap(periodCache.amountDonated, recordsById, limit),
                eventsAttended: buildTopEntriesFromMap(periodCache.eventsAttended, recordsById, limit),
                spaceVisits: buildTopEntriesFromMap(periodCache.spaceVisits, recordsById, limit),
                clubCheckInsTotal: buildTopEntriesFromMap(periodCache.clubCheckInsTotal, recordsById, limit),
                clubs
            };
        };

        res.json({
            success: true,
            generatedAt: new Date(cacheData.timestamp || Date.now()).toISOString(),
            year: cacheData.year,
            referenceDate: cacheData.referenceDate,
            thisYear: buildPeriodLeaderboard(cacheData.thisYear),
            allTime: buildPeriodLeaderboard(cacheData.allTime),
            volunteerHours: buildTopEntriesFromMap(cacheData.volunteerHours, recordsById, limit)
        });
    } catch (err) {
        console.error('❌ [SM Stats Leaderboard] Error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================================
// Staff Operations "Highlights" API
// (1) Membership Changes, (2) Funnel Stage Changes, (3) Failed Transactions
// ============================================================================
const STAFF_HIGHLIGHTS_CACHE_TTL_MS = 5 * 60 * 1000;
const FUNNEL_SNAPSHOT_FILE = path.join(__dirname, 'funnel_stage_snapshot.json');

let staffHighlightsCache = {
    timestamp: 0,
    data: null
};
let staffHighlightsBuildInFlight = null;
let funnelStageSnapshotCache = null;

function loadFunnelStageSnapshot() {
    if (funnelStageSnapshotCache) return funnelStageSnapshotCache;
    try {
        if (fs.existsSync(FUNNEL_SNAPSHOT_FILE)) {
            const raw = fs.readFileSync(FUNNEL_SNAPSHOT_FILE, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') {
                funnelStageSnapshotCache = parsed;
                return funnelStageSnapshotCache;
            }
        }
    } catch (err) {
        console.warn('⚠️ [Highlights API] Could not read funnel_stage_snapshot.json:', err.message);
    }
    return null;
}

function saveFunnelStageSnapshot(snapshotMap) {
    funnelStageSnapshotCache = snapshotMap;
    try {
        fs.writeFileSync(FUNNEL_SNAPSHOT_FILE, JSON.stringify(snapshotMap), 'utf8');
    } catch (err) {
        console.warn('⚠️ [Highlights API] Could not write funnel_stage_snapshot.json:', err.message);
    }
}

async function logFunnelStageChangeActivity({
    accountId,
    memberName = '',
    fromStage = '',
    toStage = '',
    staffName = '',
    staffUserId = '',
    source = 'Staff Portal'
}) {
    const cleanId = String(accountId || '').trim();
    if (!cleanId) return null;

    const fromNorm = normalizeFunnelStage(fromStage);
    const toNorm = normalizeFunnelStage(toStage);
    if (fromNorm === toNorm) return null;

    // Immediately update snapshot so subsequent retention cache builds do not double-log
    const snap = loadFunnelStageSnapshot();
    if (snap) {
        snap[cleanId] = toNorm;
        saveFunnelStageSnapshot(snap);
    }

    const fromLabel = fromNorm || 'Untagged';
    const toLabel = toNorm || 'Untagged';
    const todayISO = getLocalDateString();
    const apiBase = (process.env.NEON_API_URL || 'https://api.neoncrm.com/v2').replace(/\/$/, '');

    const subject = `Funnel Stage Change: ${fromLabel} -> ${toLabel}`.slice(0, 100);
    const noteLines = [
        `From: ${fromLabel}`,
        `To: ${toLabel}`,
        `Changed By: ${staffName || 'Staff'}`,
        `Source: ${source || 'Staff Portal'}`
    ];
    if (memberName) noteLines.push(`Account: ${memberName} (#${cleanId})`);

    const payload = {
        subject,
        status: { id: '4' }, // Completed
        priority: 'Normal',
        activityDates: {
            startDate: todayISO,
            timeZone: { id: '82' }
        },
        clientAccount: [{ accountId: cleanId }],
        note: noteLines.join('\n')
    };
    if (staffUserId && /^\d+$/.test(String(staffUserId).trim())) {
        payload.systemUserId = [String(staffUserId).trim()];
    }

    const res = await neonFetchWithRetry(`${apiBase}/activities`, {
        method: 'POST',
        body: JSON.stringify(payload)
    });

    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        console.warn(`⚠️ [Highlights API] Neon POST /activities (Funnel Stage Change) failed HTTP ${res.status}: ${errText}`);
        return null;
    }

    // Invalidate highlights cache so staff see the new change immediately
    staffHighlightsCache.timestamp = 0;
    const data = await res.json().catch(() => ({}));
    console.log(`✨ [Highlights API] Logged Funnel Stage Change for #${cleanId}: ${fromLabel} -> ${toLabel} (Activity #${data.id || 'n/a'})`);
    return data.id ? String(data.id) : null;
}

async function reconcileFunnelStageSnapshot(recordsById, todayISO) {
    if (!recordsById || recordsById.size === 0) return;

    const currentMap = {};
    for (const [accId, rec] of recordsById.entries()) {
        currentMap[String(accId)] = normalizeFunnelStage(rec.funnelStage || '');
    }

    const previousMap = loadFunnelStageSnapshot();
    if (!previousMap) {
        saveFunnelStageSnapshot(currentMap);
        return;
    }

    const diffs = [];
    for (const [accId, nextStage] of Object.entries(currentMap)) {
        if (!Object.prototype.hasOwnProperty.call(previousMap, accId)) {
            if (nextStage) {
                const rec = recordsById.get(accId);
                diffs.push({ accountId: accId, memberName: rec?.name || '', fromStage: '', toStage: nextStage });
            }
            continue;
        }
        const prevStage = previousMap[accId] || '';
        if (prevStage !== nextStage) {
            const rec = recordsById.get(accId);
            diffs.push({ accountId: accId, memberName: rec?.name || '', fromStage: prevStage, toStage: nextStage });
        }
    }

    saveFunnelStageSnapshot(currentMap);

    if (diffs.length === 0) return;
    const toLog = diffs.slice(0, 25);
    for (let i = 0; i < toLog.length; i++) {
        if (i > 0) await sleep(180);
        await logFunnelStageChangeActivity({
            ...toLog[i],
            staffName: 'Neon One CRM',
            source: 'Neon One CRM Sync'
        });
    }
    console.log(`✨ [Highlights API] Reconciled ${toLog.length}/${diffs.length} direct Neon One Funnel Stage changes (${todayISO}).`);
}

function classifyMembershipTier(levelName) {
    const lower = String(levelName || '').trim().toLowerCase();
    if (!lower) return 'unknown';
    if (lower.includes('locker')) return 'addon';
    if (lower.includes('club')) return 'club';
    return 'full';
}

function classifyTransactionCategory(row) {
    const memTotal = parseFloat(row['Membership Total']) || 0;
    const prodTotal = parseFloat(row['Product Purchase Total']) || 0;
    const eventTotal = parseFloat(row['Event Registration Total']) || 0;
    const donTotal = parseFloat(row['Donation Total']) || 0;
    const originCat = String(row['Transaction Origin Category'] || '').toLowerCase();
    const itemDesc = String(row['Transaction Item Description'] || '').toLowerCase();

    if (row['Membership Enrollment ID'] || row['Membership Level'] || memTotal > 0 || originCat.includes('membership')) {
        return 'membership';
    }
    if (prodTotal > 0 || originCat.includes('store') || itemDesc.includes('optional donation') || itemDesc.includes('store')) {
        return 'store';
    }
    if (row['Event Registration ID'] || row['Event Name'] || eventTotal > 0 || originCat.includes('event')) {
        return 'event';
    }
    if (row['Donation ID'] || donTotal > 0 || originCat.includes('donation')) {
        return 'donation';
    }
    return 'other';
}

function parseFunnelStageChangeFromActivity(act) {
    const subject = String(act['Activity Subject'] || '').trim();
    const note = String(act['Activity Note'] || '').trim();
    const dateISO = parseFlexibleDateToISO(act['Activity Start Date'] || act['Activity Date']);
    if (!dateISO) return null;

    const accountId = String(act['Activity Contact Account ID'] || '').trim();
    const memberName = String(act['Account Name'] || '').trim();
    const staffRaw = String(act['Activity System User'] || '').trim();

    const directMatch = subject.match(/^Funnel Stage Change:\s*(.+?)\s*(?:->|→)\s*(.+)$/i);
    if (directMatch) {
        const fromRaw = directMatch[1].trim();
        const toRaw = directMatch[2].trim();
        const fromStage = fromRaw.toLowerCase() === 'untagged' ? '' : (normalizeFunnelStage(fromRaw) || fromRaw);
        const toStage = toRaw.toLowerCase() === 'untagged' ? '' : (normalizeFunnelStage(toRaw) || toRaw);

        const changedByMatch = note.match(/Changed By:\s*(.+)/i);
        const sourceMatch = note.match(/Source:\s*(.+)/i);
        return {
            id: `funnel-${act['Activity ID'] || `${accountId}-${dateISO}-${toStage}`}`,
            activityId: String(act['Activity ID'] || ''),
            accountId,
            memberName,
            date: dateISO,
            dateFormatted: formatISOToMMDDYY(dateISO),
            fromStage,
            toStage,
            fromLabel: fromStage || 'Untagged',
            toLabel: toStage || 'Untagged',
            changedBy: (changedByMatch ? changedByMatch[1].trim() : '') || staffRaw || 'Staff',
            source: (sourceMatch ? sourceMatch[1].trim() : '') || 'Staff Portal',
            note
        };
    }

    if (/^retention outreach:/i.test(subject) && /\(marked nope\)/i.test(subject)) {
        return {
            id: `funnel-legacy-${act['Activity ID'] || `${accountId}-${dateISO}-nope`}`,
            activityId: String(act['Activity ID'] || ''),
            accountId,
            memberName,
            date: dateISO,
            dateFormatted: formatISOToMMDDYY(dateISO),
            fromStage: '',
            toStage: 'Nope',
            fromLabel: 'Previous Stage',
            toLabel: 'Nope',
            changedBy: staffRaw || 'Staff',
            source: 'Retention Outreach (Legacy)',
            note
        };
    }

    return null;
}

async function buildStaffHighlightsCache(forceRefresh = false) {
    const startTime = Date.now();
    const todayISO = getLocalDateString();

    const retentionFresh =
        !forceRefresh &&
        retentionReportsCache.timestamp > 0 &&
        Date.now() - retentionReportsCache.timestamp < RETENTION_REPORTS_CACHE_TTL_MS;

    let retentionData;
    if (retentionFresh) {
        retentionData = retentionReportsCache;
    } else {
        if (!retentionBuildInFlight) {
            retentionBuildInFlight = buildRetentionReportsCache(false).finally(() => {
                retentionBuildInFlight = null;
            });
        }
        retentionData = await retentionBuildInFlight;
    }

    const recordsById = retentionData.recordsById || new Map();

    const membershipOrderFields = [
        'Account ID',
        'Full Name (F)',
        'Email 1',
        'Phone 1 Full Number (F)',
        'Account Current Membership Status',
        'Membership Enrollment ID',
        'Membership Level',
        'Membership Term',
        'Membership Start Date',
        'Membership Expiration Date',
        'Membership Enrollment Date',
        'Membership Total',
        'Sub-total Amount',
        'Transaction Date',
        'Transaction Status',
        'Transaction Item Description',
        'Transaction Origin Category',
        'Transaction Origin Detail'
    ];

    const failedTxFields = [
        'Account ID',
        'Full Name (F)',
        'Email 1',
        'Phone 1 Full Number (F)',
        'Account Current Membership Status',
        'Transaction Date',
        'Transaction Status',
        'Sub-total Amount',
        'Total Item Cost',
        'Total Amount Paid',
        'Membership Total',
        'Donation Total',
        'Event Registration Total',
        'Product Purchase Total',
        'Fee Total Amount',
        'Tender Type',
        'Transaction Item Description',
        'Transaction Origin Category',
        'Transaction Origin Detail',
        'Payment Note',
        'Membership Enrollment ID',
        'Membership Level',
        'Donation ID',
        'Donation Campaign Name',
        'Event Registration ID',
        'Event Name',
        'Product Name',
        'Credit Card Type',
        'Credit Card Last 4 Digits',
        'Credit Card Expiration Date'
    ];

    const activityFields = [
        'Activity ID',
        'Activity Subject',
        'Activity Start Date',
        'Activity Status',
        'Activity Contact Account ID',
        'Account Name',
        'Activity System User',
        'Activity Note'
    ];

    const [
        membershipOrderRows,
        failedOrderRows,
        funnelChangeActivities,
        legacyMarkedNopeActivities
    ] = await Promise.all([
        fetchPaginatedNeonSearch(
            '/orders/search',
            [{ field: 'Membership Level', operator: 'NOT_BLANK' }],
            membershipOrderFields,
            { pageSize: 200, maxPages: 15, delayMs: 160 }
        ),
        fetchPaginatedNeonSearch(
            '/orders/search',
            [{ field: 'Transaction Status', operator: 'EQUAL', value: 'FAILED' }],
            failedTxFields,
            { pageSize: 200, maxPages: 10, delayMs: 160 }
        ),
        fetchPaginatedNeonSearch(
            '/activities/search',
            [{ field: 'Activity Subject', operator: 'CONTAIN', value: 'Funnel Stage Change' }],
            activityFields,
            { pageSize: 200, maxPages: 10, delayMs: 160 }
        ).catch(() => []),
        fetchPaginatedNeonSearch(
            '/activities/search',
            [{ field: 'Activity Subject', operator: 'CONTAIN', value: 'Marked Nope' }],
            activityFields,
            { pageSize: 200, maxPages: 5, delayMs: 160 }
        ).catch(() => [])
    ]);

    const enrollmentsByAccount = new Map();
    const succeededMembershipDatesByAccount = new Map();

    for (const row of membershipOrderRows) {
        const accountId = String(row['Account ID'] || '').trim();
        if (!accountId) continue;

        const levelName = String(row['Membership Level'] || '').trim();
        const tier = classifyMembershipTier(levelName);
        if (tier === 'addon' || tier === 'unknown') continue;

        const txStatus = String(row['Transaction Status'] || '').trim().toUpperCase();
        const enrollId = String(row['Membership Enrollment ID'] || '').trim();
        const startDate = parseFlexibleDateToISO(row['Membership Start Date']);
        const expDate = parseFlexibleDateToISO(row['Membership Expiration Date']);
        const enrollDate = parseFlexibleDateToISO(row['Membership Enrollment Date']);
        const txDate = parseFlexibleDateToISO(row['Transaction Date']);
        const effectiveDate = startDate || enrollDate || txDate;
        const amount = parseFloat(row['Membership Total']) || parseFloat(row['Sub-total Amount']) || 0;

        const cachedMember = recordsById.get(accountId);
        const entry = {
            accountId,
            memberName: String(row['Full Name (F)'] || cachedMember?.name || `Member #${accountId}`).trim(),
            email: String(row['Email 1'] || cachedMember?.email || '').trim(),
            phone: String(row['Phone 1 Full Number (F)'] || cachedMember?.phone || '').trim(),
            accountStatus: String(row['Account Current Membership Status'] || '').trim(),
            enrollId,
            enrollIdNum: parseInt(enrollId, 10) || 0,
            levelName,
            tier,
            term: String(row['Membership Term'] || '').trim(),
            startDate,
            expDate,
            txDate,
            effectiveDate,
            txStatus,
            amount,
            originDetail: String(row['Transaction Origin Detail'] || '').trim()
        };

        if (!enrollmentsByAccount.has(accountId)) {
            enrollmentsByAccount.set(accountId, []);
        }
        enrollmentsByAccount.get(accountId).push(entry);

        if (txStatus === 'SUCCEEDED' && (txDate || startDate)) {
            if (!succeededMembershipDatesByAccount.has(accountId)) {
                succeededMembershipDatesByAccount.set(accountId, []);
            }
            succeededMembershipDatesByAccount.get(accountId).push({
                date: txDate || startDate,
                level: levelName
            });
        }
    }

    const membershipChanges = [];

    for (const [accountId, rawList] of enrollmentsByAccount.entries()) {
        const dedupMap = new Map();
        for (const item of rawList) {
            const key = item.enrollId || `${item.levelName}|${item.effectiveDate}|${item.txStatus}`;
            if (!dedupMap.has(key)) dedupMap.set(key, item);
        }
        const list = Array.from(dedupMap.values());

        const succeeded = list
            .filter((m) => m.txStatus === 'SUCCEEDED' && m.effectiveDate)
            .sort((a, b) => {
                if (a.effectiveDate !== b.effectiveDate) {
                    return a.effectiveDate.localeCompare(b.effectiveDate);
                }
                return a.enrollIdNum - b.enrollIdNum;
            });

        const failedList = list.filter((m) => m.txStatus === 'FAILED');
        const canceledRows = list.filter((m) => m.txStatus === 'CANCELED' || m.txStatus === 'CANCELLED' || m.txStatus === 'REFUNDED');

        const accountStatus = list[0]?.accountStatus || '';
        const latestSucceeded = succeeded.length > 0 ? succeeded[succeeded.length - 1] : null;

        let prev = null;
        for (let i = 0; i < succeeded.length; i++) {
            const curr = succeeded[i];
            if (i === 0) {
                membershipChanges.push({
                    id: `mem-new-${accountId}-${curr.enrollId || curr.effectiveDate}`,
                    changeType: 'new_member',
                    changeLabel: 'New Member',
                    accountId,
                    memberName: curr.memberName,
                    email: curr.email,
                    phone: curr.phone,
                    date: curr.effectiveDate,
                    dateFormatted: formatISOToMMDDYY(curr.effectiveDate),
                    fromLevel: null,
                    toLevel: curr.levelName,
                    fromTier: null,
                    toTier: curr.tier,
                    amount: curr.amount,
                    currentStatus: accountStatus,
                    detail: curr.tier === 'club' ? 'Joined Club Membership' : 'Joined Full Membership'
                });
            } else if (prev) {
                const levelChanged = prev.levelName.toLowerCase() !== curr.levelName.toLowerCase();
                if (levelChanged) {
                    let changeType = 'tier_change';
                    let changeLabel = 'Changed Membership';
                    const detail = `${prev.levelName} → ${curr.levelName}`;

                    if (prev.tier === 'club' && curr.tier === 'full') {
                        changeType = 'upgrade_to_full';
                        changeLabel = 'Upgraded: Club → Full';
                    } else if (prev.tier === 'full' && curr.tier === 'club') {
                        changeType = 'downgrade_to_club';
                        changeLabel = 'Downgraded: Full → Club';
                    } else if (prev.tier === 'club' && curr.tier === 'club') {
                        changeLabel = 'Switched Club';
                    } else if (prev.tier === 'full' && curr.tier === 'full') {
                        changeLabel = 'Changed Full Tier';
                    }

                    membershipChanges.push({
                        id: `mem-chg-${accountId}-${curr.enrollId || curr.effectiveDate}`,
                        changeType,
                        changeLabel,
                        accountId,
                        memberName: curr.memberName,
                        email: curr.email,
                        phone: curr.phone,
                        date: curr.effectiveDate,
                        dateFormatted: formatISOToMMDDYY(curr.effectiveDate),
                        fromLevel: prev.levelName,
                        toLevel: curr.levelName,
                        fromTier: prev.tier,
                        toTier: curr.tier,
                        amount: curr.amount,
                        currentStatus: accountStatus,
                        detail
                    });
                } else if (prev.expDate && curr.startDate) {
                    const gapDays = diffDaysISO(prev.expDate, curr.startDate);
                    if (gapDays !== null && gapDays > 14) {
                        membershipChanges.push({
                            id: `mem-rejoin-${accountId}-${curr.enrollId || curr.effectiveDate}`,
                            changeType: 'rejoined',
                            changeLabel: 'Rejoined Member',
                            accountId,
                            memberName: curr.memberName,
                            email: curr.email,
                            phone: curr.phone,
                            date: curr.effectiveDate,
                            dateFormatted: formatISOToMMDDYY(curr.effectiveDate),
                            fromLevel: null,
                            toLevel: curr.levelName,
                            fromTier: null,
                            toTier: curr.tier,
                            amount: curr.amount,
                            currentStatus: accountStatus,
                            detail: `Rejoined after ${gapDays}-day gap`
                        });
                    }
                }
            }
            prev = curr;
        }

        const hasActiveRenewalAfter = (refDate) => {
            if (!refDate) return false;
            return succeeded.some((s) => s.effectiveDate > refDate && (!s.expDate || s.expDate >= todayISO));
        };

        let recordedCancelDate = null;

        for (const cRow of canceledRows) {
            const cDate = cRow.txDate || cRow.effectiveDate;
            if (!cDate) continue;
            if (accountStatus.toLowerCase() === 'active' && hasActiveRenewalAfter(cDate)) continue;
            if (accountStatus.toLowerCase() === 'active' && cRow.txStatus === 'REFUNDED') continue;

            recordedCancelDate = cDate;
            membershipChanges.push({
                id: `mem-cancel-row-${accountId}-${cRow.enrollId || cDate}`,
                changeType: 'canceled',
                changeLabel: cRow.txStatus === 'REFUNDED' ? 'Refunded / Canceled' : 'Canceled Membership',
                accountId,
                memberName: cRow.memberName,
                email: cRow.email,
                phone: cRow.phone,
                date: cDate,
                dateFormatted: formatISOToMMDDYY(cDate),
                fromLevel: cRow.levelName,
                toLevel: null,
                fromTier: cRow.tier,
                toTier: null,
                amount: cRow.amount,
                currentStatus: accountStatus || 'Inactive',
                detail: cRow.txStatus === 'REFUNDED' ? 'Membership refunded in Neon One' : 'Membership canceled in Neon One'
            });
        }

        if (
            accountStatus.toLowerCase() === 'inactive' &&
            latestSucceeded &&
            latestSucceeded.expDate &&
            latestSucceeded.expDate <= todayISO
        ) {
            const expDate = latestSucceeded.expDate;
            const duplicateNearCancel =
                recordedCancelDate &&
                Math.abs(diffDaysISO(recordedCancelDate, expDate) ?? 999) <= 35;

            if (!duplicateNearCancel) {
                const hadFailedRenewal = failedList.some((f) => {
                    const fDate = f.txDate || f.effectiveDate;
                    if (!fDate) return false;
                    const delta = Math.abs(diffDaysISO(expDate, fDate) ?? 999);
                    return delta <= 14;
                });

                membershipChanges.push({
                    id: `mem-ended-${accountId}-${latestSucceeded.enrollId || expDate}`,
                    changeType: 'canceled',
                    changeLabel: hadFailedRenewal ? 'Lapsed (Failed Renewal)' : 'Canceled / Ended',
                    accountId,
                    memberName: latestSucceeded.memberName,
                    email: latestSucceeded.email,
                    phone: latestSucceeded.phone,
                    date: expDate,
                    dateFormatted: formatISOToMMDDYY(expDate),
                    fromLevel: latestSucceeded.levelName,
                    toLevel: null,
                    fromTier: latestSucceeded.tier,
                    toTier: null,
                    amount: latestSucceeded.amount,
                    currentStatus: 'Inactive',
                    detail: hadFailedRenewal
                        ? 'Auto-renewal failed and membership became Inactive'
                        : 'Membership term ended / auto-renew canceled'
                });
            }
        }
    }

    membershipChanges.sort((a, b) => (b.date || '').localeCompare(a.date || ''));

    const funnelChangesMap = new Map();
    for (const act of [...funnelChangeActivities, ...legacyMarkedNopeActivities]) {
        const parsed = parseFunnelStageChangeFromActivity(act);
        if (!parsed) continue;
        if (!parsed.memberName && parsed.accountId) {
            const cached = recordsById.get(parsed.accountId);
            if (cached?.name) parsed.memberName = cached.name;
        }
        if (!funnelChangesMap.has(parsed.id)) {
            funnelChangesMap.set(parsed.id, parsed);
        }
    }
    const funnelStageChanges = Array.from(funnelChangesMap.values()).sort((a, b) =>
        (b.date || '').localeCompare(a.date || '')
    );

    const funnelBreakdown = {
        Lead: 0,
        'Special Interests': 0,
        Participant: 0,
        Active: 0,
        Leader: 0,
        Nope: 0,
        Untagged: 0,
        total: recordsById.size
    };
    for (const rec of recordsById.values()) {
        const stage = normalizeFunnelStage(rec.funnelStage || '');
        if (stage && Object.prototype.hasOwnProperty.call(funnelBreakdown, stage)) {
            funnelBreakdown[stage]++;
        } else {
            funnelBreakdown.Untagged++;
        }
    }

    const failedTransactions = [];
    for (let i = 0; i < failedOrderRows.length; i++) {
        const row = failedOrderRows[i];
        const accountId = String(row['Account ID'] || '').trim();
        const txDate = parseFlexibleDateToISO(row['Transaction Date']) || '';
        const cachedMember = recordsById.get(accountId);

        const subTotal = parseFloat(row['Sub-total Amount']);
        const fallbackTotal =
            (parseFloat(row['Membership Total']) || 0) +
            (parseFloat(row['Donation Total']) || 0) +
            (parseFloat(row['Product Purchase Total']) || 0) +
            (parseFloat(row['Event Registration Total']) || 0);
        const amount = Number.isFinite(subTotal) && subTotal > 0 ? subTotal : fallbackTotal;

        const category = classifyTransactionCategory(row);
        const memLevel = String(row['Membership Level'] || '').trim();
        const itemDescription =
            String(row['Transaction Item Description'] || '').trim() ||
            memLevel ||
            String(row['Event Name'] || row['Product Name'] || row['Donation Campaign Name'] || 'Transaction').trim();

        let resolved = false;
        let resolvedDate = null;
        if (category === 'membership' && accountId && txDate) {
            const succList = succeededMembershipDatesByAccount.get(accountId) || [];
            const later = succList
                .filter((s) => s.date >= txDate && (!memLevel || s.level.toLowerCase() === memLevel.toLowerCase()))
                .sort((a, b) => a.date.localeCompare(b.date));
            if (later.length > 0) {
                resolved = true;
                resolvedDate = later[0].date;
            }
        }

        const cardType = String(row['Credit Card Type'] || '').trim();
        const cardLast4 = String(row['Credit Card Last 4 Digits'] || '').trim();
        const cardExp = String(row['Credit Card Expiration Date'] || '').trim();

        failedTransactions.push({
            id: `fail-${accountId || 'anon'}-${txDate}-${row['Membership Enrollment ID'] || row['Donation ID'] || row['Event Registration ID'] || i}`,
            accountId,
            memberName: String(row['Full Name (F)'] || cachedMember?.name || (accountId ? `Member #${accountId}` : 'Unknown')).trim(),
            email: String(row['Email 1'] || cachedMember?.email || '').trim(),
            phone: String(row['Phone 1 Full Number (F)'] || cachedMember?.phone || '').trim(),
            accountMembershipStatus: String(row['Account Current Membership Status'] || '').trim(),
            date: txDate,
            dateFormatted: formatISOToMMDDYY(txDate),
            amount: Number(amount.toFixed(2)),
            category,
            itemDescription,
            membershipLevel: memLevel || null,
            originCategory: String(row['Transaction Origin Category'] || '').trim(),
            originDetail: String(row['Transaction Origin Detail'] || '').trim(),
            tenderType: String(row['Tender Type'] || '').trim(),
            cardType: cardType || null,
            cardLast4: cardLast4 || null,
            cardExpiration: cardExp || null,
            paymentNote: String(row['Payment Note'] || '').trim(),
            resolved,
            resolvedDate,
            resolvedDateFormatted: resolvedDate ? formatISOToMMDDYY(resolvedDate) : ''
        });
    }

    failedTransactions.sort((a, b) => (b.date || '').localeCompare(a.date || ''));

    const payload = {
        success: true,
        generatedAt: new Date().toISOString(),
        todayISO,
        membershipChanges,
        funnelStageChanges,
        funnelBreakdown,
        failedTransactions,
        summary: {
            totalMembershipChanges: membershipChanges.length,
            totalFunnelStageChanges: funnelStageChanges.length,
            totalFailedTransactions: failedTransactions.length,
            unresolvedFailedTransactions: failedTransactions.filter((t) => !t.resolved).length
        }
    };

    staffHighlightsCache = {
        timestamp: Date.now(),
        data: payload
    };

    console.log(
        `✨ [Highlights API] Built in ${Date.now() - startTime}ms: ` +
        `membershipChanges=${membershipChanges.length}, funnelChanges=${funnelStageChanges.length}, failedTx=${failedTransactions.length}`
    );

    return payload;
}

app.get('/api/staff/highlights', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const forceRefresh = req.query.refresh === 'true';

        if (
            !forceRefresh &&
            staffHighlightsCache.data &&
            Date.now() - staffHighlightsCache.timestamp < STAFF_HIGHLIGHTS_CACHE_TTL_MS
        ) {
            return res.json({
                ...staffHighlightsCache.data,
                cached: true
            });
        }

        if (!staffHighlightsBuildInFlight) {
            staffHighlightsBuildInFlight = buildStaffHighlightsCache(forceRefresh).finally(() => {
                staffHighlightsBuildInFlight = null;
            });
        }

        const data = await staffHighlightsBuildInFlight;
        res.json({
            ...data,
            cached: false
        });
    } catch (err) {
        console.error('❌ [Highlights API] GET /api/staff/highlights error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================================
// Staff Invoices & Public Multi-Month Membership Checkout APIs
// ============================================================================
const INVOICES_FALLBACK_FILE = path.join(__dirname, 'invoices_fallback.json');
const INVOICES_CACHE_TTL_MS = 60 * 1000; // 60s
const INVOICE_CATALOG_CACHE_TTL_MS = 10 * 60 * 1000; // 10m

let invoicesCache = {
    timestamp: 0,
    items: []
};

let invoiceCatalogCache = {
    timestamp: 0,
    data: null
};

let invoicesListInFlight = null;
let invoiceCatalogInFlight = null;

const payingInvoiceLocks = new Set();

function loadFallbackInvoices() {
    try {
        if (fs.existsSync(INVOICES_FALLBACK_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(INVOICES_FALLBACK_FILE, 'utf8'));
            return Array.isArray(parsed) ? parsed : [];
        }
    } catch (_) {}
    return [];
}

function saveFallbackInvoices(items) {
    try {
        fs.writeFileSync(INVOICES_FALLBACK_FILE, JSON.stringify(items, null, 2), 'utf8');
    } catch (err) {
        console.warn('⚠️ [Invoices API] Failed saving local fallback file:', err.message);
    }
}

function getInvoicePaymentConfig(catalogProcessorSettings) {
    const appSettings = getStoredAppSettings();
    const invSettings = appSettings.invoiceSettings || DEFAULT_APP_SETTINGS.invoiceSettings;
    const neonPay = catalogProcessorSettings?.neonPaySetting || {};
    const merchantId = String(neonPay.merchantId || process.env.NEON_PAY_MERCHANT_ID || '').trim();
    const publicKey = String(neonPay.publicKey || process.env.NEON_PAY_PUBLIC_KEY || '').trim();
    const hasNeonPay = Boolean(merchantId && publicKey);
    const configuredMode = invSettings.checkoutMode || 'neonpay';
    return {
        checkoutMode: hasNeonPay && configuredMode !== 'hosted_fallback' ? 'neonpay' : 'hosted_fallback',
        merchantId,
        publicKey,
        fallbackFormUrl: String(
            invSettings.fallbackFormUrl ||
            DEFAULT_APP_SETTINGS.invoiceSettings.fallbackFormUrl
        ).trim()
    };
}

function getTierSortPriority(levelName) {
    const lower = String(levelName || '').toLowerCase();
    if (lower.includes('full membership')) return 1;
    if (lower.includes('teen club') && !lower.includes('sponsored')) return 2;
    if (lower.includes('club') && !lower.includes('sponsored')) return 3;
    if (lower.includes('sponsored') && !lower.includes('teen')) return 4;
    if (lower.includes('sponsored teen')) return 5;
    if (lower.includes('fallbrook')) return 6;
    if (lower.includes('founder')) return 7;
    if (lower.includes('locker')) return 20;
    return 10;
}

async function fetchInvoiceCatalogData(forceRefresh = false) {
    const now = Date.now();
    if (
        !forceRefresh &&
        invoiceCatalogCache.data &&
        now - invoiceCatalogCache.timestamp < INVOICE_CATALOG_CACHE_TTL_MS
    ) {
        return invoiceCatalogCache.data;
    }
    if (invoiceCatalogInFlight) {
        return invoiceCatalogInFlight;
    }

    invoiceCatalogInFlight = (async () => {
        const apiBase = getNeonApiUrl();
        const [levelsRes, termsPage0Res, processorRes] = await Promise.all([
            neonFetchWithRetry(`${apiBase}/memberships/levels?status=ACTIVE`, { method: 'GET' }),
            neonFetchWithRetry(`${apiBase}/memberships/terms?pageSize=100&currentPage=0`, { method: 'GET' }),
            neonFetchWithRetry(`${apiBase}/payments/processorSettings`, { method: 'GET' })
        ]);

        const levelsData = levelsRes.ok ? await levelsRes.json().catch(() => ({})) : {};
        const termsPage0 = termsPage0Res.ok ? await termsPage0Res.json().catch(() => ({})) : {};
        const processorSettings = processorRes.ok ? await processorRes.json().catch(() => ({})) : {};

        const levels = Array.isArray(levelsData.membershipLevels) ? levelsData.membershipLevels : [];
        const terms = Array.isArray(termsPage0.membershipTerms) ? [...termsPage0.membershipTerms] : [];

        const totalTermPages = Number(termsPage0?.pagination?.totalPages || 1);
        for (let page = 1; page < Math.min(totalTermPages, 5); page++) {
            const nextRes = await neonFetchWithRetry(
                `${apiBase}/memberships/terms?pageSize=100&currentPage=${page}`,
                { method: 'GET' }
            );
            if (nextRes.ok) {
                const nextData = await nextRes.json().catch(() => ({}));
                if (Array.isArray(nextData.membershipTerms)) {
                    terms.push(...nextData.membershipTerms);
                }
            }
        }

        const termsByLevel = new Map();
        for (const t of terms) {
            const lvlId = String(t.membershipLevel?.id || '').trim();
            if (!lvlId) continue;
            if (!termsByLevel.has(lvlId)) termsByLevel.set(lvlId, []);
            termsByLevel.get(lvlId).push(t);
        }

        const tiers = [];
        for (const lvl of levels) {
            const lvlId = String(lvl.id || '').trim();
            const lvlName = String(lvl.description || lvl.name || '').trim();
            if (!lvlId || !lvlName) continue;

            const lvlTerms = termsByLevel.get(lvlId) || [];
            const joinTerms = lvlTerms.filter((t) => String(t.type || '').toUpperCase() === 'JOIN');
            const renewTerms = lvlTerms.filter((t) => String(t.type || '').toUpperCase() === 'RENEW');

            if (joinTerms.length <= 1) {
                const primaryJoin = joinTerms[0] || lvlTerms[0];
                const primaryRenew = renewTerms[0] || primaryJoin;
                if (!primaryJoin) continue;
                tiers.push({
                    key: `${lvlId}:${primaryJoin.id}`,
                    levelId: lvlId,
                    levelName: lvlName,
                    displayName: lvlName,
                    joinTermId: String(primaryJoin.id),
                    renewTermId: String(primaryRenew.id),
                    defaultMonthlyPriceCents: Math.round(Number(primaryJoin.fee || 0) * 100),
                    duration: Number(primaryJoin.duration || 1),
                    unit: String(primaryJoin.unit || 'MONTH').toUpperCase()
                });
            } else {
                for (const jt of joinTerms) {
                    const baseLabel = String(jt.display || lvlName)
                        .replace(/\s*\(join\)\s*/i, '')
                        .trim();
                    const matchingRenew =
                        renewTerms.find((rt) =>
                            String(rt.display || '')
                                .toLowerCase()
                                .includes(baseLabel.toLowerCase().split(' ')[0])
                        ) ||
                        renewTerms[0] ||
                        jt;
                    tiers.push({
                        key: `${lvlId}:${jt.id}`,
                        levelId: lvlId,
                        levelName: lvlName,
                        displayName: `${lvlName} — ${baseLabel}`,
                        joinTermId: String(jt.id),
                        renewTermId: String(matchingRenew.id),
                        defaultMonthlyPriceCents: Math.round(Number(jt.fee || 0) * 100),
                        duration: Number(jt.duration || 1),
                        unit: String(jt.unit || 'MONTH').toUpperCase()
                    });
                }
            }
        }

        tiers.sort((a, b) => {
            const pa = getTierSortPriority(a.levelName);
            const pb = getTierSortPriority(b.levelName);
            if (pa !== pb) return pa - pb;
            return a.displayName.localeCompare(b.displayName);
        });

        const data = {
            tiers,
            processorSettings,
            paymentConfig: getInvoicePaymentConfig(processorSettings),
            fetchedAt: new Date().toISOString()
        };

        invoiceCatalogCache = { timestamp: Date.now(), data };
        return data;
    })().finally(() => {
        invoiceCatalogInFlight = null;
    });

    return invoiceCatalogInFlight;
}

async function fetchAllInvoices(forceRefresh = false) {
    const now = Date.now();
    if (
        !forceRefresh &&
        invoicesCache.timestamp > 0 &&
        now - invoicesCache.timestamp < INVOICES_CACHE_TTL_MS
    ) {
        return { items: invoicesCache.items, cached: true };
    }
    if (invoicesListInFlight) {
        return invoicesListInFlight;
    }

    invoicesListInFlight = (async () => {
        const neonItems = [];
        if (process.env.NEON_ORG_ID && process.env.NEON_API_KEY) {
            try {
                const rows = await fetchPaginatedNeonSearch(
                    '/activities/search',
                    [{ field: 'Activity Subject', operator: 'CONTAIN', value: 'SM Invoice' }],
                    [
                        'Activity ID',
                        'Activity Subject',
                        'Activity Start Date',
                        'Activity Status',
                        'Activity Contact Account ID',
                        'Account Name',
                        'Activity Note'
                    ],
                    { pageSize: 200, maxPages: 10, delayMs: 80 }
                );
                for (const row of rows) {
                    const parsed = parseInvoiceFromActivity(row);
                    if (parsed && parsed.id) {
                        neonItems.push(parsed);
                    }
                }
            } catch (err) {
                console.warn('⚠️ [Invoices API] Neon search error:', err.message);
            }
        }

        const fallbackItems = loadFallbackInvoices();
        const byId = new Map();
        for (const item of [...neonItems, ...fallbackItems]) {
            if (item && item.id && !byId.has(item.id)) {
                byId.set(item.id, item);
            }
        }

        const merged = Array.from(byId.values()).sort((a, b) => {
            const ta = new Date(a.createdAt || 0).getTime();
            const tb = new Date(b.createdAt || 0).getTime();
            return tb - ta;
        });

        invoicesCache = { timestamp: Date.now(), items: merged };
        return { items: merged, cached: false };
    })().finally(() => {
        invoicesListInFlight = null;
    });

    return invoicesListInFlight;
}

async function fetchSingleInvoiceAuthoritative(invoiceId) {
    const cleanId = String(invoiceId || '').trim();
    if (!cleanId) return { invoice: null, rawActivity: null };

    if (cleanId.startsWith('local_')) {
        const fallback = loadFallbackInvoices();
        const found = fallback.find((i) => String(i.id) === cleanId) || null;
        return { invoice: found, rawActivity: null };
    }

    const apiBase = getNeonApiUrl();
    const getRes = await neonFetchWithRetry(`${apiBase}/activities/${encodeURIComponent(cleanId)}`, {
        method: 'GET'
    });
    if (!getRes.ok) {
        return { invoice: null, rawActivity: null, status: getRes.status };
    }
    const rawActivity = await getRes.json().catch(() => null);
    if (!rawActivity) return { invoice: null, rawActivity: null };
    const parsed = parseInvoiceFromActivity({
        id: rawActivity.id || cleanId,
        subject: rawActivity.subject,
        note: rawActivity.note,
        activityDates: rawActivity.activityDates,
        status: rawActivity.status,
        clientAccount: rawActivity.clientAccount
    });
    return { invoice: parsed, rawActivity };
}

async function persistInvoiceUpdate(invoiceId, rawActivity, updatedInvoice) {
    const cleanId = String(invoiceId || '').trim();
    if (cleanId.startsWith('local_')) {
        const fallback = loadFallbackInvoices();
        const nextList = fallback.map((i) => (String(i.id) === cleanId ? updatedInvoice : i));
        saveFallbackInvoices(nextList);
        invoicesCache.items = invoicesCache.items.map((i) => (String(i.id) === cleanId ? updatedInvoice : i));
        return { ok: true };
    }

    const apiBase = getNeonApiUrl();
    const putPayload = {
        ...(rawActivity || {}),
        id: rawActivity?.id || cleanId,
        subject: buildInvoiceSubject(updatedInvoice),
        status: { id: invoiceStatusToNeonStatusId(updatedInvoice.status) },
        note: buildInvoiceNoteText(updatedInvoice)
    };

    const putRes = await neonFetchWithRetry(`${apiBase}/activities/${encodeURIComponent(cleanId)}`, {
        method: 'PUT',
        body: JSON.stringify(putPayload)
    });

    if (!putRes.ok) {
        const errText = await putRes.text().catch(() => '');
        return { ok: false, status: putRes.status, error: errText };
    }

    invoicesCache.items = [
        updatedInvoice,
        ...invoicesCache.items.filter((i) => String(i.id) !== cleanId)
    ];
    return { ok: true };
}

function isOnlineTokenRestrictionError(statusCode, rawBody) {
    const text = String(rawBody || '').toLowerCase();
    return (
        text.includes('not possible to process online') ||
        text.includes('online payment') && text.includes('not support') ||
        text.includes('1024') ||
        text.includes('gateway is not supported') ||
        text.includes('payment tokens are only supported')
    );
}

async function createNeonMembershipForInvoice(invoice, paymentBlock) {
    const apiBase = getNeonApiUrl();
    const todayISO = getLocalDateString();
    const feeDollars = Number((invoice.totalCents / 100).toFixed(2));

    const payload = {
        accountId: String(invoice.memberAccountId),
        membershipLevel: {
            id: String(invoice.membershipLevelId),
            name: String(invoice.membershipLevelName)
        },
        membershipTerm: {
            id: String(invoice.membershipTermId)
        },
        autoRenewal: false,
        enrollType: invoice.enrollType === 'RENEW' ? 'RENEW' : 'JOIN',
        termUnit: 'MONTH',
        termDuration: Number(invoice.months) || 1,
        transactionDate: todayISO,
        termStartDate: invoice.coverageStartDate,
        termEndDate: invoice.coverageEndDate,
        fee: feeDollars,
        sendAcknowledgeEmail: false,
        payments: [paymentBlock]
    };

    const createRes = await neonFetchWithRetry(`${apiBase}/memberships`, {
        method: 'POST',
        headers: {
            'NEON-API-VERSION': '2.12'
        },
        body: JSON.stringify(payload)
    });

    const rawText = await createRes.text().catch(() => '');
    let data = null;
    try {
        data = JSON.parse(rawText);
    } catch (_) {}

    if (!createRes.ok) {
        let errMsg = `Neon CRM rejected membership creation (HTTP ${createRes.status}).`;
        if (Array.isArray(data) && data[0]?.message) {
            errMsg = data.map((e) => e.message).join(' · ');
        } else if (data?.message || data?.error) {
            errMsg = data.message || data.error;
        } else if (rawText) {
            errMsg = rawText.slice(0, 300);
        }
        return {
            ok: false,
            status: createRes.status,
            error: errMsg,
            rawText,
            onlineTokenRestricted: isOnlineTokenRestrictionError(createRes.status, rawText)
        };
    }

    const membershipId = String(data?.id || '').trim();
    const paymentResp = data?.paymentResponse || {};
    const paymentStatus = String(paymentResp.status || data?.status || '').toUpperCase();

    if (paymentStatus === 'FAILED' || paymentStatus === 'ERROR' || paymentStatus === 'CANCELED') {
        return {
            ok: false,
            status: 402,
            error: paymentResp.statusMessage || `Payment was declined (${paymentStatus}).`,
            rawText,
            onlineTokenRestricted: false
        };
    }

    // Verify Neon preserved the full multi-month termEndDate; if Neon defaulted to 1 month, extend it!
    if (membershipId && invoice.coverageEndDate) {
        try {
            const verifyRes = await neonFetchWithRetry(`${apiBase}/memberships/${encodeURIComponent(membershipId)}`, {
                method: 'GET',
                headers: { 'NEON-API-VERSION': '2.12' }
            });
            if (verifyRes.ok) {
                const memObj = await verifyRes.json().catch(() => null);
                const actualEnd = parseFlexibleDateToISO(memObj?.termEndDate);
                if (actualEnd && actualEnd !== invoice.coverageEndDate) {
                    console.log(
                        `🔧 [Invoices API] Adjusting Membership #${membershipId} termEndDate ${actualEnd} -> ${invoice.coverageEndDate} (${invoice.months} mos)`
                    );
                    const patchPayload = {
                        ...memObj,
                        termStartDate: invoice.coverageStartDate,
                        termEndDate: invoice.coverageEndDate,
                        termDuration: Number(invoice.months) || 1,
                        termUnit: 'MONTH',
                        autoRenewal: false
                    };
                    let fixRes = await neonFetchWithRetry(
                        `${apiBase}/memberships/${encodeURIComponent(membershipId)}`,
                        {
                            method: 'PATCH',
                            headers: { 'NEON-API-VERSION': '2.12' },
                            body: JSON.stringify({
                                termStartDate: invoice.coverageStartDate,
                                termEndDate: invoice.coverageEndDate,
                                termDuration: Number(invoice.months) || 1,
                                termUnit: 'MONTH',
                                autoRenewal: false
                            })
                        }
                    );
                    if (!fixRes.ok) {
                        fixRes = await neonFetchWithRetry(
                            `${apiBase}/memberships/${encodeURIComponent(membershipId)}`,
                            {
                                method: 'PUT',
                                headers: { 'NEON-API-VERSION': '2.12' },
                                body: JSON.stringify(patchPayload)
                            }
                        );
                    }
                    if (!fixRes.ok) {
                        const fixErr = await fixRes.text().catch(() => '');
                        console.warn(`⚠️ [Invoices API] Failed extending termEndDate on #${membershipId}: ${fixErr}`);
                    }
                }
            }
        } catch (verifyErr) {
            console.warn(`⚠️ [Invoices API] Post-create membership date check warning:`, verifyErr.message);
        }
    }

    // Update live retention cache so Staff Portal immediately sees the beneficiary as Active
    const cachedRec = retentionReportsCache?.recordsById?.get(String(invoice.memberAccountId));
    if (cachedRec) {
        cachedRec.membershipStatus = 'Active';
    }

    return {
        ok: true,
        membershipId,
        paymentId: String(paymentResp.id || ''),
        paymentStatus: paymentResp.status || data?.status || 'Succeeded',
        raw: data
    };
}

// 1. GET /api/invoices/catalog — Active Neon membership tiers + Neon Pay public settings
app.get('/api/invoices/catalog', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const forceRefresh = req.query.refresh === 'true';
        const catalog = await fetchInvoiceCatalogData(forceRefresh);
        res.json({
            success: true,
            tiers: catalog.tiers,
            paymentConfig: catalog.paymentConfig,
            fetchedAt: catalog.fetchedAt
        });
    } catch (err) {
        console.error('❌ [Invoices API] GET /api/invoices/catalog error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// 2. GET /api/invoices/member-context/:accountId — Current membership & smart start date
app.get('/api/invoices/member-context/:accountId', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const accountId = String(req.params.accountId || '').trim();
        if (!accountId || !/^\d+$/.test(accountId)) {
            return res.status(400).json({ success: false, error: 'Valid numeric accountId is required.' });
        }

        const apiBase = getNeonApiUrl();
        const [accRes, memRes] = await Promise.all([
            neonFetchWithRetry(`${apiBase}/accounts/${encodeURIComponent(accountId)}`, { method: 'GET' }),
            neonFetchWithRetry(
                `${apiBase}/accounts/${encodeURIComponent(accountId)}/memberships?pageSize=25&currentPage=0`,
                { method: 'GET' }
            )
        ]);

        if (!accRes.ok) {
            return res.status(accRes.status).json({ success: false, error: 'Failed to load Neon member profile.' });
        }

        const accData = await accRes.json().catch(() => ({}));
        const ind = accData.individualAccount || {};
        const contact = ind.primaryContact || {};
        const fullName = `${contact.firstName || ''} ${contact.lastName || ''}`.trim() || `Account #${accountId}`;
        const email = String(contact.email1 || '').trim();
        const currentStatus = String(ind.accountCurrentMembershipStatus || 'None').trim() || 'None';

        const memData = memRes.ok ? await memRes.json().catch(() => ({})) : {};
        const memberships = Array.isArray(memData.memberships) ? memData.memberships : [];
        const todayISO = getLocalDateString();

        // Find any active or future-ending succeeded membership
        let latestActiveEnd = null;
        let activeLevelId = null;
        let activeLevelName = null;
        let hasPriorMembership = memberships.length > 0;

        for (const m of memberships) {
            const st = String(m.status || '').toUpperCase();
            if (st && st !== 'SUCCEEDED') continue;
            const endISO = parseFlexibleDateToISO(m.termEndDate);
            if (endISO && endISO >= todayISO) {
                if (!latestActiveEnd || endISO > latestActiveEnd) {
                    latestActiveEnd = endISO;
                    activeLevelId = String(m.membershipLevel?.id || '') || null;
                    activeLevelName = String(m.membershipLevel?.name || '') || null;
                }
            }
        }

        const recommendedStartDate = latestActiveEnd ? addDaysToISO(latestActiveEnd, 1) : todayISO;
        const recommendedEnrollType = latestActiveEnd || hasPriorMembership ? 'RENEW' : 'JOIN';

        res.json({
            success: true,
            member: {
                accountId,
                fullName,
                email,
                currentStatus,
                activeLevelId,
                activeLevelName,
                activeTermEnd: latestActiveEnd,
                hasPriorMembership,
                recommendedStartDate,
                recommendedEnrollType
            }
        });
    } catch (err) {
        console.error('❌ [Invoices API] GET /api/invoices/member-context error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// 3. GET /api/invoices — List all staff invoices + KPI summary
app.get('/api/invoices', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const forceRefresh = req.query.refresh === 'true';
        const [{ items, cached }, catalog] = await Promise.all([
            fetchAllInvoices(forceRefresh),
            fetchInvoiceCatalogData(false).catch(() => null)
        ]);

        let unpaidCount = 0;
        let unpaidTotalCents = 0;
        let paidCount = 0;
        let paidTotalCents = 0;
        let voidCount = 0;

        for (const inv of items) {
            if (inv.status === 'paid') {
                paidCount++;
                paidTotalCents += Number(inv.totalCents || 0);
            } else if (inv.status === 'void') {
                voidCount++;
            } else {
                unpaidCount++;
                unpaidTotalCents += Number(inv.totalCents || 0);
            }
        }

        res.json({
            success: true,
            cached,
            summary: {
                totalCount: items.length,
                unpaidCount,
                unpaidTotalCents,
                paidCount,
                paidTotalCents,
                voidCount
            },
            paymentConfig: catalog?.paymentConfig || getInvoicePaymentConfig(null),
            invoices: items
        });
    } catch (err) {
        console.error('❌ [Invoices API] GET /api/invoices error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// 4. POST /api/invoices — Create a new multi-month membership invoice
app.post('/api/invoices', async (req, res) => {
    try {
        const body = req.body || {};
        const memberAccountId = String(body.memberAccountId || '').trim();
        const memberName = String(body.memberName || '').trim().slice(0, 120);
        const memberEmail = String(body.memberEmail || '').trim().slice(0, 120);
        const membershipLevelId = String(body.membershipLevelId || '').trim();
        const membershipLevelName = String(body.membershipLevelName || '').trim().slice(0, 120);
        const membershipTermId = String(body.membershipTermId || '').trim();
        const enrollType = body.enrollType === 'RENEW' ? 'RENEW' : 'JOIN';

        if (!memberAccountId || !/^\d+$/.test(memberAccountId)) {
            return res.status(400).json({ success: false, error: 'Please select a valid Neon member account.' });
        }
        if (!membershipLevelId || !membershipTermId) {
            return res.status(400).json({ success: false, error: 'Please select a valid membership tier.' });
        }

        const payerIsMember = Boolean(body.payerIsMember);
        const payerName = String(body.payerName || (payerIsMember ? memberName : '')).trim().slice(0, 120);
        const payerEmail = String(body.payerEmail || (payerIsMember ? memberEmail : '')).trim().slice(0, 120);
        const payerPhone = String(body.payerPhone || '').trim().slice(0, 40);

        if (!payerName) {
            return res.status(400).json({ success: false, error: 'Please enter the payer name (e.g. parent, grandparent, or member).' });
        }

        const startISO = parseFlexibleDateToISO(body.coverageStartDate) || getLocalDateString();
        const totals = computeInvoiceTotals({
            unitPriceCents: body.unitPriceCents,
            months: body.months,
            discountCents: body.discountCents
        });

        if (totals.totalCents <= 0) {
            return res.status(400).json({ success: false, error: 'Invoice total must be greater than $0.00.' });
        }

        const endISO = computeCoverageEndDate(startISO, totals.months);
        const dueDate = parseFlexibleDateToISO(body.dueDate) || '';
        const payerMemo = String(body.payerMemo || '').trim().slice(0, 800);
        const staffNotes = String(body.staffNotes || '').trim().slice(0, 800);
        const createdByName = String(body.createdByName || 'Staff').trim().slice(0, 100);
        const createdByAccountId = String(body.createdByAccountId || '').trim().slice(0, 40);

        const nowIso = new Date().toISOString();
        const todayISO = getLocalDateString();
        const publicToken = generatePublicToken();

        const draftInvoice = {
            id: '',
            source: 'neon',
            invoiceNumber: 'PENDING',
            publicToken,
            status: 'unpaid',
            memberAccountId,
            memberName: memberName || `Account #${memberAccountId}`,
            memberEmail,
            payerIsMember,
            payerName,
            payerEmail,
            payerPhone,
            membershipLevelId,
            membershipLevelName: membershipLevelName || 'Membership',
            membershipTermId,
            enrollType,
            months: totals.months,
            unitPriceCents: totals.unitPriceCents,
            subtotalCents: totals.subtotalCents,
            discountCents: totals.discountCents,
            totalCents: totals.totalCents,
            coverageStartDate: startISO,
            coverageEndDate: endISO,
            dueDate,
            payerMemo,
            staffNotes,
            createdByName,
            createdByAccountId,
            createdAt: nowIso,
            updatedAt: nowIso,
            paidAt: null,
            paidByName: null,
            paidByEmail: null,
            paymentMethod: null,
            paymentTransactionNumber: null,
            paymentLast4: null,
            neonMembershipId: null,
            voidedAt: null,
            voidReason: null
        };

        let createdId = null;
        let storedInNeon = false;

        if (process.env.NEON_ORG_ID && process.env.NEON_API_KEY) {
            const apiBase = getNeonApiUrl();
            const activityPayload = {
                subject: buildInvoiceSubject({ ...draftInvoice, invoiceNumber: 'NEW' }),
                status: { id: '1' }, // Not Started (Unpaid)
                priority: 'Normal',
                activityDates: {
                    startDate: todayISO,
                    timeZone: { id: '82' }
                },
                clientAccount: [{ accountId: memberAccountId }],
                note: buildInvoiceNoteText(draftInvoice)
            };

            let actRes = await neonFetchWithRetry(`${apiBase}/activities`, {
                method: 'POST',
                body: JSON.stringify(activityPayload)
            });

            if (!actRes.ok && actRes.status === 400) {
                activityPayload.status = { id: '4' };
                actRes = await neonFetchWithRetry(`${apiBase}/activities`, {
                    method: 'POST',
                    body: JSON.stringify(activityPayload)
                });
            }

            if (actRes.ok) {
                const actData = await actRes.json().catch(() => ({}));
                createdId = String(actData.id || '').trim() || null;
                storedInNeon = Boolean(createdId);
            } else {
                const errText = await actRes.text().catch(() => '');
                console.warn(`⚠️ [Invoices API] Neon POST /activities failed (HTTP ${actRes.status}): ${errText}`);
            }
        }

        const finalId = createdId || `local_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const invoiceNumber = formatInvoiceNumber(finalId, nowIso);
        const finalInvoice = {
            ...draftInvoice,
            id: finalId,
            source: storedInNeon ? 'neon' : 'local',
            invoiceNumber
        };

        if (storedInNeon && createdId) {
            // Stamp final invoiceNumber into subject & note right away
            const { rawActivity } = await fetchSingleInvoiceAuthoritative(createdId);
            await persistInvoiceUpdate(createdId, rawActivity, finalInvoice);
        } else {
            const fallback = loadFallbackInvoices();
            fallback.unshift(finalInvoice);
            saveFallbackInvoices(fallback);
        }

        invoicesCache.items = [finalInvoice, ...invoicesCache.items.filter((i) => String(i.id) !== finalId)];
        if (!invoicesCache.timestamp) invoicesCache.timestamp = Date.now();

        console.log(
            `🧾 [Invoices API] Created ${invoiceNumber} for ${finalInvoice.memberName} (#${memberAccountId}) — ` +
            `${formatCentsUsd(finalInvoice.totalCents)} (${finalInvoice.months} mos ${finalInvoice.membershipLevelName}) | Payer: ${payerName}`
        );

        res.json({ success: true, storedInNeon, invoice: finalInvoice });
    } catch (err) {
        console.error('❌ [Invoices API] POST /api/invoices error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// 5. GET /api/invoices/:invoiceId — Public sanitized invoice read (requires ?k=<publicToken>)
app.get('/api/invoices/:invoiceId', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const invoiceId = String(req.params.invoiceId || '').trim();
        const providedKey = String(req.query.k || '').trim();

        const [{ invoice }, catalog] = await Promise.all([
            fetchSingleInvoiceAuthoritative(invoiceId),
            fetchInvoiceCatalogData(false).catch(() => null)
        ]);

        if (!invoice || !verifyPublicToken(invoice.publicToken, providedKey)) {
            return res.status(404).json({
                success: false,
                error: 'Invoice not found or payment link is invalid.'
            });
        }

        const paymentConfig = catalog?.paymentConfig || getInvoicePaymentConfig(null);
        res.json({
            success: true,
            invoice: toPublicInvoice(invoice, paymentConfig)
        });
    } catch (err) {
        console.error('❌ [Invoices API] GET /api/invoices/:invoiceId error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// 6. POST /api/invoices/:invoiceId/pay — Public Neon Pay tokenized payment -> activates member in Neon CRM
app.post('/api/invoices/:invoiceId/pay', async (req, res) => {
    const invoiceId = String(req.params.invoiceId || '').trim();
    if (!invoiceId) {
        return res.status(400).json({ success: false, error: 'Invoice ID is required.' });
    }

    if (payingInvoiceLocks.has(invoiceId)) {
        return res.status(409).json({
            success: false,
            error: 'A payment for this invoice is already being processed. Please wait a moment.'
        });
    }

    payingInvoiceLocks.add(invoiceId);
    try {
        const body = req.body || {};
        const providedKey = String(body.k || '').trim();
        const paymentToken = String(body.token || '').trim();
        const cardholderFirstName = String(body.firstName || '').trim().slice(0, 80);
        const cardholderLastName = String(body.lastName || '').trim().slice(0, 80);
        const payerEmail = String(body.email || '').trim().slice(0, 120);
        const billing = body.billingAddress || {};

        const { invoice, rawActivity } = await fetchSingleInvoiceAuthoritative(invoiceId);
        if (!invoice || !verifyPublicToken(invoice.publicToken, providedKey)) {
            return res.status(404).json({
                success: false,
                error: 'Invoice not found or payment link is invalid.'
            });
        }

        if (invoice.status === 'paid') {
            const catalog = await fetchInvoiceCatalogData(false).catch(() => null);
            return res.status(409).json({
                success: false,
                alreadyPaid: true,
                error: 'This invoice has already been paid.',
                invoice: toPublicInvoice(invoice, catalog?.paymentConfig || getInvoicePaymentConfig(null))
            });
        }

        if (invoice.status === 'void') {
            return res.status(410).json({
                success: false,
                error: 'This invoice has been voided and can no longer be paid.'
            });
        }

        if (!paymentToken) {
            return res.status(400).json({
                success: false,
                error: 'Missing secure payment token from Neon Pay. Please check your card details and try again.'
            });
        }

        const feeDollars = Number((invoice.totalCents / 100).toFixed(2));
        const paidByName = `${cardholderFirstName} ${cardholderLastName}`.trim() || invoice.payerName;
        const paymentNote =
            `Paid via Social Medium Invoice #${invoice.invoiceNumber} by ${paidByName}` +
            (payerEmail ? ` (${payerEmail})` : '') +
            ` for ${invoice.memberName} (${invoice.months} mo${invoice.months === 1 ? '' : 's'} ${invoice.membershipLevelName}, ${invoice.coverageStartDate} to ${invoice.coverageEndDate}).`;

        const paymentBlock = {
            amount: feeDollars,
            tenderType: 4, // Credit Card (Online)
            note: paymentNote,
            creditCardOnline: {
                token: paymentToken,
                cardHolderEmail: payerEmail || invoice.payerEmail || invoice.memberEmail || undefined,
                billingAddress: {
                    addressLine1: String(billing.addressLine1 || '').trim(),
                    addressLine2: String(billing.addressLine2 || '').trim() || undefined,
                    city: String(billing.city || '').trim(),
                    stateProvinceCode: String(billing.stateProvinceCode || '').trim().toUpperCase(),
                    countryId: '1', // United States
                    zipCode: String(billing.zipCode || '').trim()
                }
            }
        };

        const neonResult = await createNeonMembershipForInvoice(invoice, paymentBlock);
        const catalog = await fetchInvoiceCatalogData(false).catch(() => null);
        const paymentConfig = catalog?.paymentConfig || getInvoicePaymentConfig(null);

        if (!neonResult.ok) {
            console.warn(
                `⚠️ [Invoices API] Payment failed for ${invoice.invoiceNumber}: ${neonResult.error} (restricted=${neonResult.onlineTokenRestricted})`
            );
            return res.status(neonResult.status >= 400 && neonResult.status < 600 ? neonResult.status : 400).json({
                success: false,
                onlineTokenRestricted: Boolean(neonResult.onlineTokenRestricted),
                fallbackFormUrl: paymentConfig.fallbackFormUrl,
                error: neonResult.error
            });
        }

        const nowIso = new Date().toISOString();
        const updatedInvoice = {
            ...invoice,
            status: 'paid',
            updatedAt: nowIso,
            paidAt: nowIso,
            paidByName,
            paidByEmail: payerEmail || invoice.payerEmail || null,
            paymentMethod: 'Credit Card (Neon Pay)',
            paymentTransactionNumber: neonResult.paymentId || null,
            paymentLast4: String(body.cardLast4 || '').replace(/\D/g, '').slice(-4) || null,
            neonMembershipId: neonResult.membershipId || null
        };

        await persistInvoiceUpdate(invoiceId, rawActivity, updatedInvoice);

        console.log(
            `✅ [Invoices API] PAID ${updatedInvoice.invoiceNumber} (${formatCentsUsd(updatedInvoice.totalCents)}) | ` +
            `Member #${updatedInvoice.memberAccountId} (${updatedInvoice.memberName}) Membership #${updatedInvoice.neonMembershipId} | Payer: ${paidByName}`
        );

        res.json({
            success: true,
            invoice: toPublicInvoice(updatedInvoice, paymentConfig)
        });
    } catch (err) {
        console.error('❌ [Invoices API] POST /api/invoices/:invoiceId/pay error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    } finally {
        payingInvoiceLocks.delete(invoiceId);
    }
});

// 7. POST /api/invoices/:invoiceId/activate — Staff manual/offline/fallback settlement -> activates member in Neon CRM
app.post('/api/invoices/:invoiceId/activate', async (req, res) => {
    const invoiceId = String(req.params.invoiceId || '').trim();
    if (!invoiceId) {
        return res.status(400).json({ success: false, error: 'Invoice ID is required.' });
    }
    if (payingInvoiceLocks.has(invoiceId)) {
        return res.status(409).json({ success: false, error: 'Invoice is currently being processed.' });
    }

    payingInvoiceLocks.add(invoiceId);
    try {
        const body = req.body || {};
        const { invoice, rawActivity } = await fetchSingleInvoiceAuthoritative(invoiceId);
        if (!invoice) {
            return res.status(404).json({ success: false, error: 'Invoice not found.' });
        }
        if (invoice.status === 'paid') {
            return res.status(409).json({ success: false, error: 'Invoice is already marked paid.', invoice });
        }
        if (invoice.status === 'void') {
            return res.status(400).json({ success: false, error: 'Cannot activate a voided invoice.' });
        }

        const tenderType = Number(body.tenderType) || 2; // 2 = Credit Card (Offline), 1 = Cash, 3 = Check, 10 = Other
        const tenderLabels = {
            1: 'Cash',
            2: 'Credit Card (Offline / Neon Hosted Form)',
            3: 'Check',
            8: 'Electronic Funds Transfer (Offline)',
            10: 'Other'
        };
        const paymentMethodLabel = String(body.paymentMethodLabel || tenderLabels[tenderType] || 'Offline Payment');
        const referenceNumber = String(body.referenceNumber || '').trim().slice(0, 80);
        const paidByName = String(body.paidByName || invoice.payerName).trim().slice(0, 120);
        const staffName = String(body.staffName || 'Staff').trim().slice(0, 100);
        const feeDollars = Number((invoice.totalCents / 100).toFixed(2));
        const todayISO = getLocalDateString();

        const paymentNote =
            `Settled via Social Medium Invoice #${invoice.invoiceNumber} (${paymentMethodLabel}) by ${paidByName}` +
            (referenceNumber ? ` · Ref: ${referenceNumber}` : '') +
            ` · Activated by ${staffName} for ${invoice.memberName} (${invoice.months} mos ${invoice.membershipLevelName}, ${invoice.coverageStartDate} to ${invoice.coverageEndDate}).`;

        const paymentBlock = {
            amount: feeDollars,
            tenderType,
            receivedDate: todayISO,
            note: paymentNote
        };

        const neonResult = await createNeonMembershipForInvoice(invoice, paymentBlock);
        if (!neonResult.ok) {
            return res.status(neonResult.status >= 400 && neonResult.status < 600 ? neonResult.status : 400).json({
                success: false,
                error: neonResult.error
            });
        }

        const nowIso = new Date().toISOString();
        const updatedInvoice = {
            ...invoice,
            status: 'paid',
            updatedAt: nowIso,
            paidAt: nowIso,
            paidByName,
            paidByEmail: invoice.payerEmail || null,
            paymentMethod: paymentMethodLabel,
            paymentTransactionNumber: referenceNumber || neonResult.paymentId || null,
            neonMembershipId: neonResult.membershipId || null
        };

        await persistInvoiceUpdate(invoiceId, rawActivity, updatedInvoice);

        console.log(
            `✅ [Invoices API] ACTIVATED ${updatedInvoice.invoiceNumber} (${paymentMethodLabel}) | ` +
            `Member #${updatedInvoice.memberAccountId} Membership #${updatedInvoice.neonMembershipId}`
        );

        res.json({ success: true, invoice: updatedInvoice });
    } catch (err) {
        console.error('❌ [Invoices API] POST /api/invoices/:invoiceId/activate error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    } finally {
        payingInvoiceLocks.delete(invoiceId);
    }
});

// 8. POST /api/invoices/:invoiceId/void — Staff voids an unpaid invoice
app.post('/api/invoices/:invoiceId/void', async (req, res) => {
    try {
        const invoiceId = String(req.params.invoiceId || '').trim();
        const reason = String(req.body?.reason || 'Voided by staff').trim().slice(0, 240);
        const { invoice, rawActivity } = await fetchSingleInvoiceAuthoritative(invoiceId);
        if (!invoice) {
            return res.status(404).json({ success: false, error: 'Invoice not found.' });
        }
        if (invoice.status === 'paid') {
            return res.status(400).json({ success: false, error: 'Cannot void an invoice that has already been paid.' });
        }

        const nowIso = new Date().toISOString();
        const updatedInvoice = {
            ...invoice,
            status: 'void',
            updatedAt: nowIso,
            voidedAt: nowIso,
            voidReason: reason
        };

        const persistRes = await persistInvoiceUpdate(invoiceId, rawActivity, updatedInvoice);
        if (!persistRes.ok) {
            return res.status(500).json({ success: false, error: `Failed to void invoice: ${persistRes.error}` });
        }

        console.log(`🚫 [Invoices API] VOIDED ${updatedInvoice.invoiceNumber} (${reason})`);
        res.json({ success: true, invoice: updatedInvoice });
    } catch (err) {
        console.error('❌ [Invoices API] POST /api/invoices/:invoiceId/void error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================================
// Full API Proxy for direct account lookups, check-in activities, and custom fields
// ============================================================================
const SANDBOX_MEMBER_RECORD = {
    individualAccount: {
        accountId: "sandbox-demo",
        accountCurrentMembershipStatus: "Active",
        membershipStatus: "Active",
        membershipName: "Pro Maker (Full Member)",
        primaryContact: {
            firstName: "Jordan",
            lastName: "Taylor",
            preferredName: "Jordan",
            email1: "jordan.taylor@demo-partner.com",
            phone1: "(555) 234-5678",
            gender: { code: "NB", description: "They/Them" }
        },
        accountCustomFields: [
            { id: "87", name: "Waiver", value: "Signed" },
            { id: "81", name: "Interests", value: ["3D Printing", "Laser Cutting", "Woodworking", "Electronics"] },
            { id: "83", name: "Custom Interests", value: "Rapid prototyping, cosplay, robotics" },
            { id: "114", name: "Tap Card", value: "DEMO-2026" },
            { id: "116", name: "Certifications", value: ["Laser Cutter (CO2 80W)", "3D Printing (FDM / Bambu Lab)", "Woodshop Safety & Table Saw", "Electronics & Soldering Bench", "Vinyl Cutter & Heat Press"] },
            { id: "117", name: "Portal Media", value: "https://images.unsplash.com/photo-1581092160607-ee22621dd758?auto=format&fit=crop&w=1200&q=80" },
            { id: "119", name: "Store Balance", value: "25.00" },
            { id: "120", name: "Buddy Avatar", value: "{\"bodyColor\":\"#3bc0cd\",\"eyeStyle\":\"happy\",\"mouthStyle\":\"smile\",\"clothes\":\"apron\",\"hat\":\"goggles\",\"shoes\":\"sneakers\",\"accessory\":\"wrench\"}" },
            { id: "121", name: "Buddy Bucks", value: "175" },
            { id: "122", name: "XP", value: "420" },
            { id: "123", name: "Board Member", value: "true" },
            { id: "125", name: "Volunteer Hours", value: "25.0" },
            { id: "126", name: "Volunteer", value: "true" }
        ]
    }
};

function isSandboxRequest(str) {
    if (!str) return false;
    const clean = String(str).toLowerCase();
    return clean.includes('demo') || clean.includes('sandbox') || clean.includes('test') || clean.includes('5552345678') || clean.includes('555-234-5678');
}

app.all('/api/*', async (req, res) => {
    try {
        const neonPath = req.path.replace('/api', '');

        // Intercept search for Sandbox Demo Account
        if (neonPath === '/v2/accounts/search') {
            const bodyStr = JSON.stringify(req.body || {});
            if (isSandboxRequest(bodyStr)) {
                return res.json({
                    pagination: { totalResults: 1, currentPage: 0, totalPages: 1 },
                    searchResults: [
                        {
                            "Account ID": "sandbox-demo",
                            "First Name": "Jordan",
                            "Last Name": "Taylor",
                            "Preferred Name": "Jordan",
                            "Email 1": "jordan.taylor@demo-partner.com",
                            "Phone 1": "(555) 234-5678",
                            "Membership Status": "Active",
                            "Membership Tier": "Community Pro Maker"
                        }
                    ]
                });
            }
        }

        // Intercept account fetch for Sandbox Demo Account
        if (neonPath.startsWith('/v2/accounts/')) {
            const targetId = neonPath.replace('/v2/accounts/', '').split('/')[0].split('?')[0];
            if (isSandboxRequest(targetId)) {
                if (neonPath.includes('/eventRegistrations')) {
                    return res.json({
                        eventRegistrations: [
                            { eventId: "demo-workshop", eventName: "Makerspace Orientation & Tour" }
                        ]
                    });
                }
                if (['PATCH', 'PUT'].includes(req.method)) {
                    return res.json({ accountId: "sandbox-demo", success: true });
                }
                return res.json(SANDBOX_MEMBER_RECORD);
            }
        }

        // Intercept activity check-in creation
        if (neonPath === '/v2/activities' && req.method === 'POST') {
            const actBodyStr = JSON.stringify(req.body || {});
            if (isSandboxRequest(actBodyStr)) {
                return res.json({ activityId: "sandbox-demo-activity", success: true });
            }
        }

        const url = `https://api.neoncrm.com${neonPath}${req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : ''}`;
        
        const fetchOptions = {
            method: req.method,
            headers: { 
                'Authorization': `Basic ${getNeonAuth()}`, 
                'Content-Type': 'application/json' 
            }
        };

        if (['POST', 'PATCH', 'PUT'].includes(req.method)) {
            fetchOptions.body = JSON.stringify(req.body);
        }

        const response = await fetch(url, fetchOptions);
        const text = await response.text();
        try {
            const data = JSON.parse(text);
            res.status(response.status).json(data);
        } catch (e) {
            res.status(response.status).send(text);
        }
    } catch (error) {
        console.error("Proxy Error:", error.message);
        res.status(500).json({ error: 'Neon API Connection Failed', message: error.message });
    }
});

app.listen(port, () => {
    console.log(`Kiosk Proxy & Neon Dashboard API active on port ${port}`);
    initializeScheduler();
});
