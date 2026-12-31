package com.dramanitam.app;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.os.Build;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class NotificationHelper {

    public static final String CHANNEL_ID = "dramanitam_releases";
    public static final String EXTRA_DRAMA_ID = "dn_drama_id";
    public static final String EXTRA_EPISODE_ID = "dn_episode_id";

    private static final String PREFS_NAME = "dramanitam_notif_prefs";
    private static final String KEY_SEEN_IDS = "seen_notif_ids_csv";
    private static final String KEY_LAST_CHECK_MS = "last_notif_check_ms";
    private static final int MAX_SEEN_HISTORY = 60;

    private static final ExecutorService EXECUTOR = Executors.newSingleThreadExecutor();

    private NotificationHelper() {}

    public static void ensureChannel(Context context) {
        if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        NotificationChannel existing = manager.getNotificationChannel(CHANNEL_ID);
        if (existing != null) return;

        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "New Drama & Episode Alerts",
                NotificationManager.IMPORTANCE_HIGH
        );
        channel.setDescription("Get notified immediately whenever a new drama or episode is posted on DramaNitam.");
        channel.enableLights(true);
        channel.setLightColor(Color.parseColor("#EC4899"));
        channel.enableVibration(true);
        channel.setLockscreenVisibility(android.app.Notification.VISIBILITY_PUBLIC);
        manager.createNotificationChannel(channel);
    }

    public static boolean hasNotificationPermission(Context context) {
        if (context == null) return false;
        if (Build.VERSION.SDK_INT >= 33) {
            return ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                    == PackageManager.PERMISSION_GRANTED;
        }
        return NotificationManagerCompat.from(context).areNotificationsEnabled();
    }

    public static synchronized boolean isNotificationSeen(Context context, String notifId) {
        if (context == null || notifId == null || notifId.trim().isEmpty()) return false;
        return getSeenList(context).contains(notifId.trim());
    }

    public static synchronized void markNotificationSeen(Context context, String notifId) {
        if (context == null || notifId == null || notifId.trim().isEmpty()) return;
        String cleanId = notifId.trim().replace(",", "_");
        Set<String> set = new LinkedHashSet<>(getSeenList(context));
        set.remove(cleanId);
        set.add(cleanId);
        List<String> list = new ArrayList<>(set);
        if (list.size() > MAX_SEEN_HISTORY) {
            list = list.subList(list.size() - MAX_SEEN_HISTORY, list.size());
        }
        String joined = String.join(",", list);
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_SEEN_IDS, joined)
                .apply();
    }

    public static long getLastCheckTimestampMs(Context context) {
        if (context == null) return System.currentTimeMillis();
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        long saved = prefs.getLong(KEY_LAST_CHECK_MS, 0L);
        if (saved <= 0L) {
            long now = System.currentTimeMillis();
            prefs.edit().putLong(KEY_LAST_CHECK_MS, now).apply();
            return now;
        }
        return saved;
    }

    public static void setLastCheckTimestampMs(Context context, long tsMs) {
        if (context == null || tsMs <= 0L) return;
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putLong(KEY_LAST_CHECK_MS, tsMs)
                .apply();
    }

    private static List<String> getSeenList(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String raw = prefs.getString(KEY_SEEN_IDS, "");
        if (raw == null || raw.isEmpty()) return new ArrayList<>();
        return new ArrayList<>(Arrays.asList(raw.split(",")));
    }

    public static void showReleaseNotificationAsync(
            Context context,
            String notifId,
            String title,
            String body,
            String posterUrl,
            String dramaId,
            String episodeId,
            boolean forceShow
    ) {
        if (context == null) return;
        final Context appCtx = context.getApplicationContext();
        final String cleanId = (notifId != null && !notifId.trim().isEmpty())
                ? notifId.trim()
                : ("dn_" + System.currentTimeMillis());

        if (!forceShow && isNotificationSeen(appCtx, cleanId)) {
            return;
        }
        if (!hasNotificationPermission(appCtx)) {
            return;
        }

        ensureChannel(appCtx);
        markNotificationSeen(appCtx, cleanId);

        final String safeTitle = (title != null && !title.trim().isEmpty()) ? title.trim() : "DramaNitam";
        final String safeBody = (body != null && !body.trim().isEmpty())
                ? body.trim()
                : "New drama or episode posted on DramaNitam.";

        EXECUTOR.execute(() -> {
            Bitmap posterThumb = loadThumbnailBitmap(posterUrl);
            if (posterThumb == null) {
                posterThumb = BitmapFactory.decodeResource(appCtx.getResources(), R.mipmap.ic_launcher);
            }
            postSystemNotification(appCtx, cleanId, safeTitle, safeBody, posterThumb, dramaId, episodeId);
        });
    }

    public static void showReleaseNotificationSync(
            Context context,
            String notifId,
            String title,
            String body,
            String posterUrl,
            String dramaId,
            String episodeId
    ) {
        if (context == null) return;
        final Context appCtx = context.getApplicationContext();
        final String cleanId = (notifId != null && !notifId.trim().isEmpty())
                ? notifId.trim()
                : ("dn_" + System.currentTimeMillis());

        if (isNotificationSeen(appCtx, cleanId) || !hasNotificationPermission(appCtx)) {
            return;
        }

        ensureChannel(appCtx);
        markNotificationSeen(appCtx, cleanId);

        final String safeTitle = (title != null && !title.trim().isEmpty()) ? title.trim() : "DramaNitam";
        final String safeBody = (body != null && !body.trim().isEmpty())
                ? body.trim()
                : "New drama or episode posted on DramaNitam.";

        Bitmap posterThumb = loadThumbnailBitmap(posterUrl);
        if (posterThumb == null) {
            posterThumb = BitmapFactory.decodeResource(appCtx.getResources(), R.mipmap.ic_launcher);
        }
        postSystemNotification(appCtx, cleanId, safeTitle, safeBody, posterThumb, dramaId, episodeId);
    }

    private static void postSystemNotification(
            Context appCtx,
            String notifId,
            String title,
            String body,
            Bitmap largeIcon,
            String dramaId,
            String episodeId
    ) {
        Intent launchIntent = new Intent(appCtx, MainActivity.class);
        launchIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
        if (dramaId != null && !dramaId.trim().isEmpty()) {
            launchIntent.putExtra(EXTRA_DRAMA_ID, dramaId.trim());
        }
        if (episodeId != null && !episodeId.trim().isEmpty()) {
            launchIntent.putExtra(EXTRA_EPISODE_ID, episodeId.trim());
        }

        int requestCode = Math.abs(notifId.hashCode());
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            piFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent pendingIntent = PendingIntent.getActivity(appCtx, requestCode, launchIntent, piFlags);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(appCtx, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_dramanitam)
                .setColor(Color.parseColor("#EC4899"))
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle()
                        .setBigContentTitle(title)
                        .bigText(body))
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setDefaults(NotificationCompat.DEFAULT_ALL)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setCategory(NotificationCompat.CATEGORY_RECOMMENDATION)
                .setContentIntent(pendingIntent);

        if (largeIcon != null) {
            builder.setLargeIcon(largeIcon);
        }

        try {
            NotificationManagerCompat.from(appCtx).notify(requestCode, builder.build());
        } catch (SecurityException ignored) {
            // Permission revoked concurrently
        }
    }

    private static Bitmap loadThumbnailBitmap(String rawUrl) {
        if (rawUrl == null || !rawUrl.trim().startsWith("https://")) {
            return null;
        }
        HttpURLConnection conn = null;
        try {
            URL url = new URL(rawUrl.trim());
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(4500);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", "DramaNitamAndroid/2.0");
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) return null;
            try (InputStream is = conn.getInputStream()) {
                Bitmap decoded = BitmapFactory.decodeStream(is);
                if (decoded == null) return null;
                int size = 192;
                int w = decoded.getWidth();
                int h = decoded.getHeight();
                if (w <= 0 || h <= 0) return decoded;
                int cropSize = Math.min(w, h);
                int x = Math.max(0, (w - cropSize) / 2);
                int y = Math.max(0, (h - cropSize) / 5);
                if (y + cropSize > h) y = 0;
                Bitmap square = Bitmap.createBitmap(decoded, x, y, cropSize, cropSize);
                Bitmap scaled = Bitmap.createScaledBitmap(square, size, size, true);
                if (square != decoded && square != scaled) square.recycle();
                if (decoded != scaled) decoded.recycle();
                return scaled;
            }
        } catch (Exception ignored) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
