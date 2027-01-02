(function (root) {
    'use strict';

    // Valores que Twitch cambia cuando toca anuncios, tokens o tipos de reproductor.
    const TSAConfig = {
        CLIENT_ID: 'kimne78kx3ncx6brgo4mv6wki5h1ko',
        PLAYBACK_ACCESS_TOKEN_HASH: 'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9',
        GQL_URL: 'https://gql.twitch.tv/gql',
        USHER_HOST: 'usher.ttvnw.net',
        ADS_HOST: 'edge.ads.twitch.tv',

        AD_SIGNIFIERS: [
            'stitched-ad',
            'EXT-X-CUE-OUT',
            'twitch-stitched',
            'EXT-X-DATERANGE:CLASS="twitch-maf-ad"'
        ],
        KNOWN_NON_AD_SIGNIFIERS: [
            'twitch-session',
            'twitch-stream-source',
            'twitch-ad-quartile',
            'twitch-assignment',
            'twitch-trigger'
        ],
        AD_SEGMENT_URL_PATTERNS: ['/adsquared/', '/_404/', '/processing'],
        STITCHED_AD_CLASS: 'CLASS="twitch-stitched-ad"',
        STREAM_SOURCE_CLASS: 'CLASS="twitch-stream-source"',
        LIVE_STREAM_SOURCE: 'STREAM-SOURCE="live"',
        LIVE_SEGMENT_TITLE: ',live',
        MIDROLL_MARKERS: ['"MIDROLL"', '"midroll"'],

        // Hoy todos estos tipos responden; el orden prueba primero los que suelen venir sin corte.
        BACKUP_PLAYER_TYPES: ['site', 'embed', 'popout', 'thunderdome', 'mobile_web'],
        BACKUP_PREROLL_TYPE: 'site-PS4',
        BACKUP_LOW_QUALITY_TYPE: 'autoplay',
        BACKUP_ANDROID_TYPE: 'site-android',
        BACKUP_PIP_TYPE: 'picture-by-picture',
        BACKUP_PIP_ANDROID_TYPE: 'picture-by-picture-android',
        BACKUP_PLATFORM_SUFFIXES: ['ps4', 'ps5', 'android', 'ios', 'web'],
        AUTOPLAY_PLATFORM: 'android',
        DEFAULT_PLATFORM: 'web',

        MAIN_END_TRAILING_LIVE: 4,
        BACKUP_END_TRAILING_LIVE: 2,
        CLEAN_PLAYLISTS_TO_END_BREAK: 1,
        BACKUP_SEARCH_MS: 5000,
        BACKUP_RETRY_MS: 3000,
        AD_BREAK_MAX_MS: 120000,
        AD_RECOVERY_FAIL_LIMIT: 2,
        MIN_PLAYLIST_SEGMENTS: 2,

        GQL_TIMEOUT_MS: 8000,
        BACKUP_SESSION_REFRESH_MS: 60000,
        COLD_START_MS: 90000,
        FAILED_BACKUP_COOLDOWN_MS: 5000,
        SIGNED_OUT_FAILURE_LIMIT: 3,
        RECOVER_COOLDOWN_MS: 4000,
        PLAYBACK_MONITOR_MS: 600,
        FREEZE_TICKS_RELOAD: 5,
        FREEZE_TICKS_STALL: 10,

        // Si el directo se para, se espera un poco y se intenta recuperar.
        STALL_MS: 6000,
        WAITING_MS: 6000,
        ERROR_GRACE_MS: 1500,
        OFFLINE_GRACE_MS: 4000,
        WATCHDOG_TICK_MS: 2000,
        PAGE_SETTLE_MS: 8000,
        SOFT_RECOVER_AT_MS: 6000,
        PLAYER_RELOAD_AT_MS: 12000,
        TAB_RELOAD_AT_MS: 20000,
        AD_SWAP_GRACE_MS: 8000,
        GUARD_MAX_MS: 12000,
        HARD_RELOAD_WINDOW_MS: 300000,
        HARD_RELOAD_MAX: 3,
        LIVE_CHECK_CACHE_MS: 15000,
        PLAYBACK_PREFS_TTL_MS: 120000,
        DEBUG_LOG_MAX: 200
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = TSAConfig;
    }
    root.TSAConfig = TSAConfig;
})(typeof globalThis !== 'undefined' ? globalThis : this);
