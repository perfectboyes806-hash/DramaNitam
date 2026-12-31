package com.dramanitam.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.Dialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.PorterDuff;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Message;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.browser.customtabs.CustomTabColorSchemeParams;
import androidx.browser.customtabs.CustomTabsClient;
import androidx.browser.customtabs.CustomTabsIntent;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout;

import com.google.android.gms.auth.api.signin.GoogleSignIn;
import com.google.android.gms.auth.api.signin.GoogleSignInAccount;
import com.google.android.gms.auth.api.signin.GoogleSignInClient;
import com.google.android.gms.auth.api.signin.GoogleSignInOptions;
import com.google.android.gms.auth.api.signin.GoogleSignInStatusCodes;
import com.google.android.gms.common.api.ApiException;
import com.google.android.gms.tasks.Task;

import org.json.JSONObject;

import java.util.Collections;
import java.util.Locale;

public class MainActivity extends AppCompatActivity {

    private static final String APP_URL =
            "https://ais-pre-q6w7mxx5type4ary65ybah-1073504740470.asia-southeast1.run.app";
    private static final String BOOT_AUTH_TOKEN = "one_token_to_rule_them_all";
    private static final String FIREBASE_WEB_CLIENT_ID =
            "212260431886-i3nls02p4gnmkdrntduv09c8a4br1b6o.apps.googleusercontent.com";

    private FrameLayout rootLayout;
    private SwipeRefreshLayout swipeRefreshLayout;
    private WebView webView;
    private ProgressBar progressBar;
    private LinearLayout errorOverlay;
    private FrameLayout fullscreenContainer;
    private View customView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private Dialog popupDialog;
    private boolean forceLandscapeRequested = false;

    private ValueCallback<Uri[]> filePathCallback;
    private ActivityResultLauncher<Intent> fileChooserLauncher;
    private ActivityResultLauncher<String> notificationPermissionLauncher;
    private GoogleSignInClient googleSignInClient;
    private ActivityResultLauncher<Intent> googleSignInLauncher;
    private String pendingAuthBridgeUrl;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        Window window = getWindow();
        if (window != null) {
            WindowCompat.setDecorFitsSystemWindows(window, false);
            window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
            window.setStatusBarColor(Color.parseColor("#09090D"));
            window.setNavigationBarColor(Color.parseColor("#09090D"));
            WindowInsetsControllerCompat insetsController =
                    WindowCompat.getInsetsController(window, window.getDecorView());
            if (insetsController != null) {
                insetsController.setAppearanceLightStatusBars(false);
                insetsController.setAppearanceLightNavigationBars(false);
            }
        }

        fileChooserLauncher = registerForActivityResult(
                new ActivityResultContracts.StartActivityForResult(),
                result -> {
                    if (filePathCallback == null) return;
                    Uri[] results = null;
                    if (result.getResultCode() == Activity.RESULT_OK && result.getData() != null) {
                        results = WebChromeClient.FileChooserParams.parseResult(
                                result.getResultCode(), result.getData());
                    }
                    filePathCallback.onReceiveValue(results);
                    filePathCallback = null;
                }
        );

        GoogleSignInOptions gso = new GoogleSignInOptions.Builder(GoogleSignInOptions.DEFAULT_SIGN_IN)
                .requestIdToken(FIREBASE_WEB_CLIENT_ID)
                .requestEmail()
                .build();
        googleSignInClient = GoogleSignIn.getClient(this, gso);
        googleSignInLauncher = registerForActivityResult(
                new ActivityResultContracts.StartActivityForResult(),
                result -> handleGoogleSignInActivityResult(result.getData())
        );
        notificationPermissionLauncher = registerForActivityResult(
                new ActivityResultContracts.RequestPermission(),
                granted -> {
                    if (Boolean.TRUE.equals(granted)) {
                        NotificationHelper.ensureChannel(this);
                        ReleaseCheckJobService.schedulePeriodicCheck(this);
                    }
                    if (webView != null) {
                        final String js = "window.__onNotificationPermissionResult && window.__onNotificationPermissionResult("
                                + (Boolean.TRUE.equals(granted) ? "true" : "false") + ");";
                        webView.post(() -> webView.evaluateJavascript(js, null));
                    }
                }
        );

        rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(Color.parseColor("#09090D"));

        swipeRefreshLayout = new SwipeRefreshLayout(this);
        swipeRefreshLayout.setColorSchemeColors(
                Color.parseColor("#EC4899"),
                Color.parseColor("#A855F7")
        );
        swipeRefreshLayout.setProgressBackgroundColorSchemeColor(Color.parseColor("#14141D"));

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#09090D"));
        configureWebView(webView, true);

        swipeRefreshLayout.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));
        swipeRefreshLayout.setOnRefreshListener(() -> webView.reload());
        swipeRefreshLayout.setOnChildScrollUpCallback((parent, child) ->
                customView != null || webView.getScrollY() > 0
        );

        rootLayout.addView(swipeRefreshLayout, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        progressBar.getProgressDrawable().setColorFilter(
                Color.parseColor("#EC4899"),
                PorterDuff.Mode.SRC_IN
        );
        FrameLayout.LayoutParams pbParams = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(3)
        );
        pbParams.gravity = Gravity.TOP;
        rootLayout.addView(progressBar, pbParams);

        errorOverlay = buildErrorOverlay();
        errorOverlay.setVisibility(View.GONE);
        rootLayout.addView(errorOverlay, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        fullscreenContainer = new FrameLayout(this);
        fullscreenContainer.setBackgroundColor(Color.BLACK);
        fullscreenContainer.setVisibility(View.GONE);
        rootLayout.addView(fullscreenContainer, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        setContentView(rootLayout);

        ViewCompat.setOnApplyWindowInsetsListener(rootLayout, (v, windowInsets) -> {
            Insets bars = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
            );
            Insets ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
            int bottomInset = Math.max(bars.bottom, ime.bottom);

            if (swipeRefreshLayout != null
                    && swipeRefreshLayout.getLayoutParams() instanceof FrameLayout.LayoutParams) {
                FrameLayout.LayoutParams lp =
                        (FrameLayout.LayoutParams) swipeRefreshLayout.getLayoutParams();
                if (lp.leftMargin != bars.left
                        || lp.topMargin != bars.top
                        || lp.rightMargin != bars.right
                        || lp.bottomMargin != bottomInset) {
                    lp.setMargins(bars.left, bars.top, bars.right, bottomInset);
                    swipeRefreshLayout.setLayoutParams(lp);
                }
            }

            if (progressBar != null
                    && progressBar.getLayoutParams() instanceof FrameLayout.LayoutParams) {
                FrameLayout.LayoutParams pbLp =
                        (FrameLayout.LayoutParams) progressBar.getLayoutParams();
                if (pbLp.leftMargin != bars.left
                        || pbLp.topMargin != bars.top
                        || pbLp.rightMargin != bars.right) {
                    pbLp.setMargins(bars.left, bars.top, bars.right, 0);
                    progressBar.setLayoutParams(pbLp);
                }
            }

            if (errorOverlay != null) {
                int pad = dp(24);
                errorOverlay.setPadding(
                        pad + bars.left,
                        pad + bars.top,
                        pad + bars.right,
                        pad + bottomInset
                );
            }

            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(rootLayout);

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (customView != null) {
                    hideCustomViewInternal();
                    return;
                }
                if (popupDialog != null && popupDialog.isShowing()) {
                    popupDialog.dismiss();
                    return;
                }
                if (webView != null && webView.canGoBack()) {
                    webView.goBack();
                    return;
                }
                setEnabled(false);
                getOnBackPressedDispatcher().onBackPressed();
            }
        });

        NotificationHelper.ensureChannel(this);
        ReleaseCheckJobService.schedulePeriodicCheck(this);
        requestNotificationPermissionOnceOnBoot();

        handleIncomingIntent(getIntent());
    }

    private void requestNotificationPermissionOnceOnBoot() {
        if (Build.VERSION.SDK_INT < 33 || NotificationHelper.hasNotificationPermission(this)) {
            return;
        }
        SharedPreferences prefs = getSharedPreferences("dramanitam_notif_prefs", MODE_PRIVATE);
        if (prefs.getBoolean("asked_post_notif_once", false)) {
            return;
        }
        prefs.edit().putBoolean("asked_post_notif_once", true).apply();
        if (notificationPermissionLauncher != null) {
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIncomingIntent(intent);
    }

    private void handleIncomingIntent(Intent intent) {
        if (intent != null && Intent.ACTION_VIEW.equals(intent.getAction()) && intent.getData() != null) {
            Uri dataUri = intent.getData();
            if ("dramanitam".equalsIgnoreCase(dataUri.getScheme())
                    && "auth-callback".equalsIgnoreCase(dataUri.getHost())) {
                if (webView != null) {
                    webView.post(() -> webView.evaluateJavascript(
                            "window.__onAuthBridgeCallback && window.__onAuthBridgeCallback();",
                            null
                    ));
                }
                return;
            }
        }

        String notifDramaId = intent != null ? intent.getStringExtra(NotificationHelper.EXTRA_DRAMA_ID) : null;
        String notifEpisodeId = intent != null ? intent.getStringExtra(NotificationHelper.EXTRA_EPISODE_ID) : null;
        String shareCode = null;
        if (intent != null && Intent.ACTION_VIEW.equals(intent.getAction()) && intent.getData() != null) {
            Uri dataUri = intent.getData();
            String scheme = dataUri.getScheme() != null ? dataUri.getScheme().toLowerCase() : "";
            String host = dataUri.getHost() != null ? dataUri.getHost().toLowerCase() : "";
            String path = dataUri.getPath() != null ? dataUri.getPath() : "";
            if ("dramanitam".equals(scheme) && "open".equals(host)) {
                String qDrama = dataUri.getQueryParameter("drama");
                String qEp = dataUri.getQueryParameter("ep");
                String qShare = dataUri.getQueryParameter("s");
                if (qDrama != null && !qDrama.trim().isEmpty()) {
                    notifDramaId = qDrama.trim();
                    notifEpisodeId = (qEp != null && !qEp.trim().isEmpty()) ? qEp.trim() : null;
                } else if (qShare != null && !qShare.trim().isEmpty()) {
                    shareCode = qShare.trim();
                }
            } else if ("https".equals(scheme) && path.startsWith("/s/")) {
                String seg = path.substring("/s/".length());
                int slash = seg.indexOf('/');
                if (slash >= 0) seg = seg.substring(0, slash);
                if (seg != null && !seg.trim().isEmpty()) {
                    shareCode = seg.trim();
                }
            } else if ("https".equals(scheme) && path.startsWith("/share/")) {
                String seg = path.substring("/share/".length());
                int slash = seg.indexOf('/');
                if (slash >= 0) seg = seg.substring(0, slash);
                String qEp = dataUri.getQueryParameter("ep");
                if (seg != null && !seg.trim().isEmpty()) {
                    notifDramaId = seg.trim();
                    notifEpisodeId = (qEp != null && !qEp.trim().isEmpty()) ? qEp.trim() : null;
                }
            }
        }
        if (notifDramaId != null && !notifDramaId.trim().isEmpty()) {
            intent.removeExtra(NotificationHelper.EXTRA_DRAMA_ID);
            intent.removeExtra(NotificationHelper.EXTRA_EPISODE_ID);
            if (webView != null && webView.getUrl() != null) {
                final String dId = notifDramaId.trim();
                final String eId = notifEpisodeId != null ? notifEpisodeId.trim() : "";
                final String js = "window.__onNotificationDeepLink && window.__onNotificationDeepLink("
                        + JSONObject.quote(dId) + ", " + JSONObject.quote(eId) + ");";
                webView.post(() -> webView.evaluateJavascript(js, null));
                return;
            }
        } else if (shareCode != null && !shareCode.trim().isEmpty()) {
            if (webView != null && webView.getUrl() != null) {
                final String sCode = shareCode.trim();
                final String js = "window.__onShareCodeDeepLink && window.__onShareCodeDeepLink("
                        + JSONObject.quote(sCode) + ");";
                webView.post(() -> webView.evaluateJavascript(js, null));
                return;
            }
        }

        String target = APP_URL;
        boolean hasExplicitIntentUrl = false;
        if (notifDramaId != null && !notifDramaId.trim().isEmpty()) {
            Uri.Builder ub = Uri.parse(APP_URL).buildUpon()
                    .appendQueryParameter("drama", notifDramaId.trim());
            if (notifEpisodeId != null && !notifEpisodeId.trim().isEmpty()) {
                ub.appendQueryParameter("ep", notifEpisodeId.trim());
            }
            target = ub.build().toString();
            hasExplicitIntentUrl = true;
        } else if (shareCode != null && !shareCode.trim().isEmpty()) {
            target = Uri.parse(APP_URL).buildUpon()
                    .appendQueryParameter("s", shareCode.trim())
                    .build().toString();
            hasExplicitIntentUrl = true;
        } else if (intent != null && Intent.ACTION_VIEW.equals(intent.getAction()) && intent.getData() != null) {
            String candidate = intent.getDataString();
            if (candidate != null && isAllowedInAppUrl(Uri.parse(candidate))) {
                target = candidate;
                hasExplicitIntentUrl = true;
            }
        }

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        cookieManager.setAcceptThirdPartyCookies(webView, true);
        cookieManager.setCookie(APP_URL,
                "__SECURE-aistudio_auth_flow_may_set_cookies=true; Path=/; Secure; SameSite=None");
        String existingCookies = cookieManager.getCookie(APP_URL);
        boolean hasAuthCookie = existingCookies != null
                && existingCookies.contains("__SECURE-aistudio_auth_token=");
        if (!hasAuthCookie) {
            cookieManager.setCookie(APP_URL,
                    "__SECURE-aistudio_auth_token=" + BOOT_AUTH_TOKEN + "; Path=/; Secure; SameSite=None");
            if (!target.contains("__aistudio_auth_token=")) {
                Uri built = Uri.parse(target).buildUpon()
                        .appendQueryParameter("__aistudio_auth_token", BOOT_AUTH_TOKEN)
                        .build();
                target = built.toString();
            }
        }
        cookieManager.flush();

        if (webView.getUrl() == null || hasExplicitIntentUrl) {
            webView.loadUrl(target);
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void configureWebView(WebView target, boolean isMain) {
        WebSettings settings = target.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(true);
        settings.setSupportMultipleWindows(true);
        settings.setLoadsImagesAutomatically(true);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(false);
        settings.setTextZoom(100);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        target.setInitialScale(0);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        }

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            cookieManager.setAcceptThirdPartyCookies(target, true);
        }

        String defaultUa = settings.getUserAgentString();
        if (defaultUa != null) {
            if (isMain) {
                if (!defaultUa.contains("; wv")) {
                    settings.setUserAgentString(defaultUa.replace(")", "; wv)"));
                }
            } else {
                String cleanPopupUa = defaultUa
                        .replace("; wv)", ")")
                        .replace("; wv;", ";")
                        .replace("; wv", "")
                        .replace("Version/4.0 ", "");
                settings.setUserAgentString(cleanPopupUa);
            }
        }

        if (isMain) {
            target.addJavascriptInterface(new DramaNitamBridge(), "DramaNitamAndroid");
        }

        target.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(
                    String url,
                    String userAgent,
                    String contentDisposition,
                    String mimetype,
                    long contentLength
            ) {
                if (url == null || url.isEmpty()) return;
                Uri parsed = Uri.parse(url);
                if (isOpenBrowserBridgeUrl(parsed)) {
                    String externalTarget = parsed.getQueryParameter("u");
                    if (externalTarget != null && !externalTarget.isEmpty()) {
                        openExternalInChrome(externalTarget);
                        return;
                    }
                }
                openExternalInChrome(url);
            }
        });

        target.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request != null ? request.getUrl() : null;
                return handleNavigationUri(uri);
            }

            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                if (url == null) return false;
                return handleNavigationUri(Uri.parse(url));
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                if (!isMain) return;
                if (isGatewayLogoOrAuthPage(url)) {
                    webView.setAlpha(0f);
                    view.evaluateJavascript(
                            "(function(){try{document.documentElement.style.background='#09090d';if(document.body){document.body.style.opacity='0';document.body.style.background='#09090d';}}catch(e){}})();",
                            null
                    );
                } else {
                    webView.setAlpha(1f);
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                if (!isMain) return;
                if (isGatewayLogoOrAuthPage(url)) {
                    webView.setAlpha(0f);
                    view.evaluateJavascript(
                            "(function(){try{document.documentElement.style.background='#09090d';if(document.body){document.body.style.opacity='0';document.body.style.background='#09090d';}}catch(e){}})();",
                            null
                    );
                } else {
                    webView.setAlpha(1f);
                    progressBar.setVisibility(View.GONE);
                    swipeRefreshLayout.setRefreshing(false);
                }
            }

            @Override
            public void onReceivedError(
                    WebView view,
                    WebResourceRequest request,
                    WebResourceError error
            ) {
                super.onReceivedError(view, request, error);
                if (isMain && request != null && request.isForMainFrame()) {
                    swipeRefreshLayout.setRefreshing(false);
                    showErrorOverlay();
                }
            }
        });

        target.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (!isMain) return;
                if (newProgress >= 100) {
                    progressBar.setVisibility(View.GONE);
                } else {
                    progressBar.setVisibility(View.VISIBLE);
                    progressBar.setProgress(newProgress);
                }
            }

            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (!isMain) {
                    super.onShowCustomView(view, callback);
                    return;
                }
                if (customView != null) {
                    fullscreenContainer.removeAllViews();
                    if (customViewCallback != null) {
                        try {
                            customViewCallback.onCustomViewHidden();
                        } catch (Exception ignored) {
                            // ignore callback cleanup errors
                        }
                    }
                    customView = null;
                    customViewCallback = null;
                }
                customView = view;
                customViewCallback = callback;
                fullscreenContainer.removeAllViews();
                fullscreenContainer.addView(view, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                ));
                fullscreenContainer.setVisibility(View.VISIBLE);
                swipeRefreshLayout.setEnabled(false);
                setImmersiveMode(true);
                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
            }

            @Override
            public void onHideCustomView() {
                if (isMain) {
                    hideCustomViewInternal();
                } else {
                    super.onHideCustomView();
                }
            }

            @Override
            public boolean onShowFileChooser(
                    WebView webView,
                    ValueCallback<Uri[]> filePathCallback,
                    FileChooserParams fileChooserParams
            ) {
                if (MainActivity.this.filePathCallback != null) {
                    MainActivity.this.filePathCallback.onReceiveValue(null);
                }
                MainActivity.this.filePathCallback = filePathCallback;
                try {
                    Intent intent = fileChooserParams.createIntent();
                    fileChooserLauncher.launch(intent);
                    return true;
                } catch (Exception e) {
                    MainActivity.this.filePathCallback = null;
                    return false;
                }
            }

            @Override
            public boolean onCreateWindow(
                    WebView view,
                    boolean isDialog,
                    boolean isUserGesture,
                    Message resultMsg
            ) {
                WebView childWebView = new WebView(MainActivity.this);
                configureWebView(childWebView, false);

                Dialog dialog = new Dialog(MainActivity.this, android.R.style.Theme_Black_NoTitleBar_Fullscreen);
                dialog.setContentView(childWebView);
                dialog.setOnDismissListener(d -> {
                    childWebView.destroy();
                    if (popupDialog == dialog) {
                        popupDialog = null;
                    }
                });

                childWebView.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                        Uri u = req != null ? req.getUrl() : null;
                        if (u != null && !isAllowedAuthOrAppUri(u)) {
                            openExternalInChrome(u.toString());
                            dialog.dismiss();
                            return true;
                        }
                        return false;
                    }

                    @Override
                    public void onPageFinished(WebView v, String url) {
                        super.onPageFinished(v, url);
                        CookieManager.getInstance().flush();
                    }
                });

                childWebView.setWebChromeClient(new WebChromeClient() {
                    @Override
                    public void onCloseWindow(WebView windowView) {
                        dialog.dismiss();
                    }
                });

                popupDialog = dialog;
                dialog.show();

                WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                transport.setWebView(childWebView);
                resultMsg.sendToTarget();
                return true;
            }
        });
    }

    private void hideCustomViewInternal() {
        if (customView == null) return;
        fullscreenContainer.removeAllViews();
        fullscreenContainer.setVisibility(View.GONE);
        customView = null;
        if (customViewCallback != null) {
            customViewCallback.onCustomViewHidden();
            customViewCallback = null;
        }
        swipeRefreshLayout.setEnabled(!forceLandscapeRequested);
        setImmersiveMode(forceLandscapeRequested);
        if (!forceLandscapeRequested) {
            ViewCompat.requestApplyInsets(rootLayout);
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
        }
    }

    private void setImmersiveMode(boolean enabled) {
        Window window = getWindow();
        if (window == null) return;
        WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(window, window.getDecorView());
        if (controller == null) return;
        if (enabled) {
            controller.setSystemBarsBehavior(
                    WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            controller.hide(WindowInsetsCompat.Type.systemBars());
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars());
        }
    }

    private boolean handleNavigationUri(Uri uri) {
        if (uri == null) return false;
        String raw = uri.toString();
        String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase(Locale.US) : "";

        if ("intent".equals(scheme)) {
            openIntentUriInExternalBrowser(raw);
            return true;
        }

        if (isOpenBrowserBridgeUrl(uri)) {
            String target = uri.getQueryParameter("u");
            if (target != null && !target.isEmpty()) {
                openExternalInChrome(target);
                return true;
            }
        }

        if ("http".equals(scheme) || "https".equals(scheme)) {
            if (isAllowedAuthOrAppUri(uri)) {
                return false;
            }
            openExternalInChrome(raw);
            return true;
        }

        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(intent);
        } catch (Exception ignored) {
            // Ignore unhandled custom scheme
        }
        return true;
    }

    private boolean isOpenBrowserBridgeUrl(@NonNull Uri uri) {
        String path = uri.getPath();
        return path != null && path.startsWith("/api/open-browser");
    }

    private boolean isGatewayLogoOrAuthPage(String url) {
        if (url == null || url.isEmpty()) return false;
        try {
            Uri parsed = Uri.parse(url);
            String host = parsed.getHost() != null ? parsed.getHost().toLowerCase(Locale.US) : "";
            String path = parsed.getPath() != null ? parsed.getPath().toLowerCase(Locale.US) : "";
            return path.contains("__cookie_check")
                    || host.equals("aistudio.google.com")
                    || host.equals("makersuite.google.com");
        } catch (Exception ignored) {
            return false;
        }
    }

    private boolean isAllowedInAppUrl(@NonNull Uri uri) {
        String host = uri.getHost() != null ? uri.getHost().toLowerCase(Locale.US) : "";
        return host.endsWith(".run.app") || host.equals("localhost");
    }

    private boolean isAllowedAuthOrAppUri(@NonNull Uri uri) {
        String host = uri.getHost() != null ? uri.getHost().toLowerCase(Locale.US) : "";
        if (isAllowedInAppUrl(uri)) return true;
        return host.equals("aistudio.google.com")
                || host.equals("makersuite.google.com")
                || host.equals("accounts.google.com")
                || host.startsWith("accounts.google.")
                || host.equals("apis.google.com")
                || host.equals("consent.google.com")
                || host.equals("myaccount.google.com")
                || host.equals("gds.google.com")
                || host.equals("ogs.google.com")
                || host.equals("accounts.youtube.com")
                || host.endsWith(".firebaseapp.com")
                || host.endsWith(".web.app")
                || host.equals("appleid.apple.com")
                || host.equals("github.com");
    }

    private void openIntentUriInExternalBrowser(String rawIntentUrl) {
        try {
            Intent parsed = Intent.parseUri(rawIntentUrl, Intent.URI_INTENT_SCHEME);
            String fallback = parsed.getStringExtra("browser_fallback_url");
            if (fallback != null && !fallback.isEmpty()) {
                openExternalInChrome(fallback);
                return;
            }
            if (parsed.getDataString() != null) {
                openExternalInChrome(parsed.getDataString());
                return;
            }
            startActivity(parsed);
        } catch (Exception ignored) {
            // Ignore invalid intent URI
        }
    }

    private void openExternalInChrome(String url) {
        if (url == null || url.isEmpty()) return;
        Uri uri = Uri.parse(url);
        try {
            Intent chromeIntent = new Intent(Intent.ACTION_VIEW, uri);
            chromeIntent.addCategory(Intent.CATEGORY_BROWSABLE);
            chromeIntent.setPackage("com.android.chrome");
            chromeIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(chromeIntent);
            return;
        } catch (Exception ignored) {
            // Chrome not installed, fall back to any default external browser
        }
        try {
            Intent browserIntent = new Intent(Intent.ACTION_VIEW, uri);
            browserIntent.addCategory(Intent.CATEGORY_BROWSABLE);
            browserIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(browserIntent);
        } catch (Exception ignored) {
            // No external browser available
        }
    }

    private void handleGoogleSignInActivityResult(Intent data) {
        try {
            Task<GoogleSignInAccount> task = GoogleSignIn.getSignedInAccountFromIntent(data);
            GoogleSignInAccount account = task.getResult(ApiException.class);
            String idToken = account != null ? account.getIdToken() : null;
            if (idToken != null && !idToken.isEmpty()) {
                String email = account.getEmail() != null ? account.getEmail() : "";
                String js = "window.__onNativeGoogleSignInSuccess && window.__onNativeGoogleSignInSuccess("
                        + JSONObject.quote(idToken) + ", " + JSONObject.quote(email) + ");";
                if (webView != null) {
                    webView.post(() -> webView.evaluateJavascript(js, null));
                }
                return;
            }
        } catch (ApiException e) {
            int code = e.getStatusCode();
            if (code == GoogleSignInStatusCodes.SIGN_IN_CANCELLED) {
                if (webView != null) {
                    webView.post(() -> webView.evaluateJavascript(
                            "window.__onNativeGoogleSignInCancelled && window.__onNativeGoogleSignInCancelled();",
                            null
                    ));
                }
                return;
            }
        } catch (Exception ignored) {
            // Fall through to passwordless Connect with Gmail sheet
        }

        if (pendingAuthBridgeUrl != null && !pendingAuthBridgeUrl.isEmpty()) {
            launchAuthCustomTab(pendingAuthBridgeUrl);
            if (webView != null) {
                webView.post(() -> webView.evaluateJavascript(
                        "window.__onNativeGoogleSignInFallback && window.__onNativeGoogleSignInFallback(true);",
                        null
                ));
            }
            return;
        }

        if (webView != null) {
            webView.post(() -> webView.evaluateJavascript(
                    "window.__onNativeGoogleSignInFallback && window.__onNativeGoogleSignInFallback();",
                    null
            ));
        }
    }

    private void launchAuthCustomTab(String url) {
        if (url == null || url.isEmpty()) return;
        Uri uri = Uri.parse(url);
        try {
            CustomTabColorSchemeParams darkParams = new CustomTabColorSchemeParams.Builder()
                    .setToolbarColor(Color.parseColor("#09090D"))
                    .setNavigationBarColor(Color.parseColor("#09090D"))
                    .build();

            int screenHeight = getResources().getDisplayMetrics().heightPixels;
            int sheetHeight = Math.max(dp(460), Math.round(screenHeight * 0.78f));

            CustomTabsIntent.Builder builder = new CustomTabsIntent.Builder();
            builder.setDefaultColorSchemeParams(darkParams);
            builder.setColorScheme(CustomTabsIntent.COLOR_SCHEME_DARK);
            builder.setShowTitle(true);
            builder.setToolbarCornerRadiusDp(20);
            builder.setInitialActivityHeightPx(sheetHeight, CustomTabsIntent.ACTIVITY_HEIGHT_ADJUSTABLE);

            CustomTabsIntent customTabsIntent = builder.build();
            String packageName = CustomTabsClient.getPackageName(
                    this,
                    Collections.singletonList("com.android.chrome"),
                    false
            );
            if (packageName != null && !packageName.isEmpty()) {
                customTabsIntent.intent.setPackage(packageName);
            }
            customTabsIntent.launchUrl(this, uri);
            return;
        } catch (Exception ignored) {
            // Fall back to external browser if Custom Tabs unavailable
        }
        openExternalInChrome(url);
    }

    public class DramaNitamBridge {
        @JavascriptInterface
        public void openExternalUrl(String url) {
            runOnUiThread(() -> openExternalInChrome(url));
        }

        @JavascriptInterface
        public void openCustomTabUrl(String url) {
            runOnUiThread(() -> launchAuthCustomTab(url));
        }

        @JavascriptInterface
        public void startGoogleSignIn(String bridgeUrl) {
            runOnUiThread(() -> {
                pendingAuthBridgeUrl = bridgeUrl != null ? bridgeUrl : "";
                if (googleSignInClient == null || googleSignInLauncher == null) {
                    boolean hasBridge = pendingAuthBridgeUrl != null && !pendingAuthBridgeUrl.isEmpty();
                    if (hasBridge) {
                        launchAuthCustomTab(pendingAuthBridgeUrl);
                    }
                    if (webView != null) {
                        final String jsFlag = hasBridge ? "true" : "false";
                        webView.post(() -> webView.evaluateJavascript(
                                "window.__onNativeGoogleSignInFallback && window.__onNativeGoogleSignInFallback(" + jsFlag + ");",
                                null
                        ));
                    }
                    return;
                }
                googleSignInClient.signOut().addOnCompleteListener(MainActivity.this, task -> {
                    try {
                        googleSignInLauncher.launch(googleSignInClient.getSignInIntent());
                    } catch (Exception e) {
                        boolean hasBridge = pendingAuthBridgeUrl != null && !pendingAuthBridgeUrl.isEmpty();
                        if (hasBridge) {
                            launchAuthCustomTab(pendingAuthBridgeUrl);
                        }
                        if (webView != null) {
                            final String jsFlag = hasBridge ? "true" : "false";
                            webView.post(() -> webView.evaluateJavascript(
                                    "window.__onNativeGoogleSignInFallback && window.__onNativeGoogleSignInFallback(" + jsFlag + ");",
                                    null
                            ));
                        }
                    }
                });
            });
        }

        @JavascriptInterface
        public void setLandscape(boolean enabled) {
            runOnUiThread(() -> {
                forceLandscapeRequested = enabled;
                setRequestedOrientation(enabled
                        ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                        : ActivityInfo.SCREEN_ORIENTATION_PORTRAIT);
                setImmersiveMode(enabled);
                if (swipeRefreshLayout != null) {
                    swipeRefreshLayout.setEnabled(!enabled && customView == null);
                }
                if (!enabled) {
                    ViewCompat.requestApplyInsets(rootLayout);
                }
            });
        }

        @JavascriptInterface
        public boolean isNotificationsSupported() {
            return true;
        }

        @JavascriptInterface
        public String getNotificationPermission() {
            if (NotificationHelper.hasNotificationPermission(MainActivity.this)) {
                return "granted";
            }
            if (Build.VERSION.SDK_INT >= 33) {
                SharedPreferences prefs = getSharedPreferences("dramanitam_notif_prefs", MODE_PRIVATE);
                boolean requestedBefore = prefs.getBoolean("asked_post_notif_explicit", false)
                        || prefs.getBoolean("asked_post_notif_once", false);
                if (requestedBefore && !shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)) {
                    return "denied";
                }
                return "default";
            }
            return NotificationManagerCompat.from(MainActivity.this).areNotificationsEnabled() ? "granted" : "denied";
        }

        @JavascriptInterface
        public void requestNotificationPermission() {
            runOnUiThread(() -> {
                if (NotificationHelper.hasNotificationPermission(MainActivity.this)) {
                    if (webView != null) {
                        webView.post(() -> webView.evaluateJavascript(
                                "window.__onNotificationPermissionResult && window.__onNotificationPermissionResult(true);",
                                null
                        ));
                    }
                    return;
                }
                if (Build.VERSION.SDK_INT >= 33 && notificationPermissionLauncher != null) {
                    getSharedPreferences("dramanitam_notif_prefs", MODE_PRIVATE)
                            .edit()
                            .putBoolean("asked_post_notif_explicit", true)
                            .apply();
                    notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS);
                } else {
                    if (webView != null) {
                        webView.post(() -> webView.evaluateJavascript(
                                "window.__onNotificationPermissionResult && window.__onNotificationPermissionResult(false);",
                                null
                        ));
                    }
                }
            });
        }

        @JavascriptInterface
        public void showNotification(
                String notifId,
                String title,
                String body,
                String posterUrl,
                String dramaId,
                String episodeId
        ) {
            NotificationHelper.showReleaseNotificationAsync(
                    MainActivity.this,
                    notifId,
                    title,
                    body,
                    posterUrl,
                    dramaId,
                    episodeId,
                    false
            );
        }

        @JavascriptInterface
        public void forceShowNotification(
                String notifId,
                String title,
                String body,
                String posterUrl,
                String dramaId,
                String episodeId
        ) {
            NotificationHelper.showReleaseNotificationAsync(
                    MainActivity.this,
                    notifId,
                    title,
                    body,
                    posterUrl,
                    dramaId,
                    episodeId,
                    true
            );
        }

        @JavascriptInterface
        public void markNotificationSeen(String notifId) {
            NotificationHelper.markNotificationSeen(MainActivity.this, notifId);
        }

        @JavascriptInterface
        public void resetOrientation() {
            runOnUiThread(() -> {
                forceLandscapeRequested = false;
                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                if (customView == null) {
                    setImmersiveMode(false);
                    ViewCompat.requestApplyInsets(rootLayout);
                }
                if (swipeRefreshLayout != null) {
                    swipeRefreshLayout.setEnabled(customView == null);
                }
            });
        }
    }

    private LinearLayout buildErrorOverlay() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setGravity(Gravity.CENTER);
        layout.setBackgroundColor(Color.parseColor("#09090D"));
        int pad = dp(24);
        layout.setPadding(pad, pad, pad, pad);

        TextView title = new TextView(this);
        title.setText("DramaNitam");
        title.setTextColor(Color.WHITE);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setGravity(Gravity.CENTER);
        layout.addView(title);

        TextView subtitle = new TextView(this);
        subtitle.setText("Check your internet connection and tap Retry to load DramaNitam.");
        subtitle.setTextColor(Color.parseColor("#9EA0B8"));
        subtitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        subtitle.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams subParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        subParams.topMargin = dp(10);
        subParams.bottomMargin = dp(20);
        layout.addView(subtitle, subParams);

        Button retryBtn = new Button(this);
        retryBtn.setText("Retry");
        retryBtn.setTextColor(Color.WHITE);
        retryBtn.setAllCaps(false);
        GradientDrawable btnBg = new GradientDrawable(
                GradientDrawable.Orientation.TL_BR,
                new int[]{Color.parseColor("#EC4899"), Color.parseColor("#A855F7")}
        );
        btnBg.setCornerRadius(dp(12));
        retryBtn.setBackground(btnBg);
        retryBtn.setPadding(dp(28), dp(12), dp(28), dp(12));
        retryBtn.setOnClickListener(v -> {
            errorOverlay.setVisibility(View.GONE);
            webView.loadUrl(APP_URL);
        });
        layout.addView(retryBtn);
        return layout;
    }

    private void showErrorOverlay() {
        if (errorOverlay != null) {
            errorOverlay.setVisibility(View.VISIBLE);
        }
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
    }

    @Override
    protected void onPause() {
        if (webView != null) webView.onPause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        if (popupDialog != null && popupDialog.isShowing()) {
            popupDialog.dismiss();
        }
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }
}
