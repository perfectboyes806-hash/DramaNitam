package com.dramanitam.app;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class ReleaseCheckJobService extends JobService {

    private static final int JOB_ID = 4207;
    private static final long CHECK_INTERVAL_MS = 15L * 60L * 1000L;
    private static final String RECENT_ENDPOINT =
            "https://ais-pre-q6w7mxx5type4ary65ybah-1073504740470.asia-southeast1.run.app/api/notifications/recent";

    private static final ExecutorService JOB_EXECUTOR = Executors.newSingleThreadExecutor();

    public static void schedulePeriodicCheck(Context context) {
        if (context == null) return;
        NotificationHelper.getLastCheckTimestampMs(context);
        JobScheduler scheduler = (JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (scheduler == null) return;

        for (JobInfo existing : scheduler.getAllPendingJobs()) {
            if (existing.getId() == JOB_ID) {
                return;
            }
        }

        ComponentName component = new ComponentName(context, ReleaseCheckJobService.class);
        JobInfo jobInfo = new JobInfo.Builder(JOB_ID, component)
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPeriodic(CHECK_INTERVAL_MS)
                .setPersisted(true)
                .build();
        scheduler.schedule(jobInfo);
    }

    @Override
    public boolean onStartJob(JobParameters params) {
        final Context appCtx = getApplicationContext();
        JOB_EXECUTOR.execute(() -> {
            try {
                if (NotificationHelper.hasNotificationPermission(appCtx)) {
                    fetchAndNotify(appCtx);
                }
            } catch (Exception ignored) {
                // Retry on next scheduled window
            } finally {
                jobFinished(params, false);
            }
        });
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return true;
    }

    private static void fetchAndNotify(Context context) {
        long sinceMs = NotificationHelper.getLastCheckTimestampMs(context);
        HttpURLConnection conn = null;
        try {
            URL url = new URL(RECENT_ENDPOINT + "?since=" + sinceMs);
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(6000);
            conn.setRequestProperty("Accept", "application/json");
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) return;

            StringBuilder sb = new StringBuilder();
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    sb.append(line);
                }
            }

            JSONObject json = new JSONObject(sb.toString());
            long serverTime = json.optLong("serverTime", System.currentTimeMillis());
            JSONArray items = json.optJSONArray("notifications");
            long maxItemTime = sinceMs;
            if (items != null && items.length() > 0) {
                int startIdx = Math.max(0, items.length() - 3);
                for (int i = startIdx; i < items.length(); i++) {
                    JSONObject item = items.optJSONObject(i);
                    if (item == null) continue;
                    String id = item.optString("id", "");
                    String title = item.optString("title", "DramaNitam");
                    String body = item.optString("body", "New release on DramaNitam!");
                    String posterUrl = item.optString("posterUrl", "");
                    String dramaId = item.optString("dramaId", "");
                    String episodeId = item.optString("episodeId", "");
                    long createdAt = item.optLong("createdAt", 0L);
                    if (createdAt > maxItemTime) maxItemTime = createdAt;

                    NotificationHelper.showReleaseNotificationSync(
                            context, id, title, body, posterUrl, dramaId, episodeId
                    );
                }
            }
            NotificationHelper.setLastCheckTimestampMs(context, Math.max(serverTime, maxItemTime));
        } catch (Exception ignored) {
            // Ignore transient network failures
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
