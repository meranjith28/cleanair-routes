/* CleanAir Routes settings.
   Real sensor data (OpenAQ) needs ONE of:
   - openaqProxy: URL of your Cloudflare Worker (recommended: the key stays secret, see worker/openaq-proxy.js), or
   - openaqKey:   a free OpenAQ key used directly (browsers may block this; the key is public on GitHub Pages).
   With neither, the app uses the CAMS model. */
window.CA_CONFIG = { openaqProxy: "", openaqKey: "" };
