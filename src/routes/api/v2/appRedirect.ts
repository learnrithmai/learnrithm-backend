/**
 * Smart redirect page for email deep links. Served publicly (no auth — opened
 * from email clients). Handles three cases:
 *  1. App installed → JS tries learnrithm://assignments/{id} (opens the app).
 *  2. App NOT installed + iOS → apple-itunes-app meta shows a NATIVE Smart
 *     Banner in Safari ("Open" / "Install"), + JS auto-redirects to the native
 *     App Store (itms-apps:// — opens the store app, not a web page).
 *  3. App NOT installed + Android → JS auto-redirects to the native Play Store
 *     (market:// — opens the store app directly).
 *
 * NOTE: The "TikTok-style in-app bottom sheet" (SKOverlay) is an IN-APP feature
 * (the user must already be inside an app's web view). From EMAIL, the user is
 * in their email client — so the Smart Banner + native store redirect is the
 * best achievable. SKOverlay can be added later inside the app's own web views.
 */
import { Router, Request, Response } from 'express';

const router = Router();

const IOS_STORE = 'https://apps.apple.com/us/app/learnrithm-ai-ai-study-app/id6764579820';
const IOS_STORE_NATIVE = 'itms-apps://apps.apple.com/us/app/learnrithm-ai-ai-study-app/id6764579820';
const ANDROID_STORE = 'https://play.google.com/store/apps/details?id=com.learnrithmai.learnrithmaiteacher';
const ANDROID_STORE_NATIVE = 'market://details?id=com.learnrithmai.learnrithmaiteacher';

router.get('/o/a/:assignmentId', (req: Request, res: Response) => {
  const id = req.params.assignmentId;
  const appLink = `learnrithm://assignments/${id}`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
  <!-- iOS Smart Banner: shows a NATIVE bar in Safari ("Open" / "Install") -->
  <meta name="apple-itunes-app" content="app-id=6764579820, app-argument=${appLink}">
  <title>Opening Learnrithm AI…</title>
  <style>
    * { margin:0; padding:0; box-sizing:border-box; }
    body { font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;
           text-align:center; padding:60px 24px; background:#f9fafb; color:#1f2937; min-height:100vh;
           display:flex; flex-direction:column; align-items:center; justify-content:center; }
    h2 { margin-bottom:8px; }
    p { color:#6b7280; margin-bottom:20px; }
    .btn { display:inline-block; padding:14px 36px; background:#4f46e5; color:#fff;
           text-decoration:none; border-radius:12px; font-weight:600; font-size:17px; margin:6px; }
    .btn.secondary { background:#fff; color:#4f46e5; border:2px solid #4f46e5; }
    .links { margin-top:16px; }
    .links a { display:inline-block; margin:4px 8px; color:#6b7280; text-decoration:none; font-size:14px; }
    .spinner { width:32px; height:32px; border:3px solid #e5e7eb; border-top-color:#4f46e5;
               border-radius:50%; animation:spin 0.8s linear infinite; margin-bottom:16px; }
    @keyframes spin { to { transform:rotate(360deg); } }
  </style>
</head>
<body>
  <div id="loading">
    <div class="spinner"></div>
    <h2>Opening Learnrithm AI…</h2>
    <p>If the app doesn't open in a moment, tap below.</p>
    <a href="${appLink}" class="btn">Open in App</a>
  </div>
  <div id="fallback" style="display:none;">
    <h2 style="margin-bottom:4px;">Get Learnrithm AI</h2>
    <p>Your personalized AI study companion.</p>
    <a href="${IOS_STORE_NATIVE}" class="btn">Download for iOS</a>
    <a href="${ANDROID_STORE_NATIVE}" class="btn secondary">Download for Android</a>
    <div class="links">
      <a href="${IOS_STORE}">App Store</a>
      <a href="${ANDROID_STORE}">Google Play</a>
    </div>
  </div>
  <script>
    // 1. Try to open the app via custom scheme
    window.location.href = '${appLink}';
    // 2. After 2.5s, if still here (app didn't open), redirect to native store
    setTimeout(function() {
      var ua = navigator.userAgent || '';
      if (/iPhone|iPad|iPod/.test(ua)) {
        // iOS: try native App Store scheme (opens the store app directly)
        window.location.href = '${IOS_STORE_NATIVE}';
      } else if (/Android/.test(ua)) {
        // Android: try native Play Store scheme
        window.location.href = '${ANDROID_STORE_NATIVE}';
      } else {
        // Desktop: show download buttons
        document.getElementById('loading').style.display = 'none';
        document.getElementById('fallback').style.display = 'flex';
        document.getElementById('fallback').style.flexDirection = 'column';
        document.getElementById('fallback').style.alignItems = 'center';
      }
    }, 2500);
  </script>
</body>
</html>`;

  res.type('html').send(html);
});

export default router;
