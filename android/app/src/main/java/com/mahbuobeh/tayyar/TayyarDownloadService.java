package com.mahbuobeh.tayyar;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import java.util.concurrent.atomic.AtomicInteger;

public class TayyarDownloadService extends Service {
    public static final String CHANNEL_ID = "tayyar_downloads_channel";
    public static final int NOTIFICATION_ID = 6824;

    private static final String ACTION_START = "com.mahbuobeh.tayyar.ACTION_START_DL";
    private static final String ACTION_UPDATE = "com.mahbuobeh.tayyar.ACTION_UPDATE_DL";
    private static final String ACTION_STOP = "com.mahbuobeh.tayyar.ACTION_STOP_DL";
    private static final String EXTRA_TITLE = "title";
    private static final String EXTRA_PERCENT = "percent";

    private static final AtomicInteger activeCount = new AtomicInteger(0);
    private PowerManager.WakeLock wakeLock;

    public static void onTaskStarted(Context context, String filename) {
        activeCount.incrementAndGet();
        try {
            Intent intent = new Intent(context, TayyarDownloadService.class);
            intent.setAction(ACTION_START);
            intent.putExtra(EXTRA_TITLE, filename != null ? filename : "Downloading...");
            intent.putExtra(EXTRA_PERCENT, 0);
            ContextCompat.startForegroundService(context, intent);
        } catch (Exception ignored) {
        }
    }

    public static void updateProgress(Context context, String filename, int percent) {
        if (activeCount.get() <= 0) return;
        try {
            Intent intent = new Intent(context, TayyarDownloadService.class);
            intent.setAction(ACTION_UPDATE);
            intent.putExtra(EXTRA_TITLE, filename != null ? filename : "Downloading...");
            intent.putExtra(EXTRA_PERCENT, Math.max(0, Math.min(100, percent)));
            context.startService(intent);
        } catch (Exception ignored) {
        }
    }

    public static void onTaskFinished(Context context) {
        int remaining = activeCount.decrementAndGet();
        if (remaining <= 0) {
            activeCount.set(0);
            try {
                Intent intent = new Intent(context, TayyarDownloadService.class);
                intent.setAction(ACTION_STOP);
                context.startService(intent);
            } catch (Exception ignored) {
            }
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannel();
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Tayyar:DownloadWakeLock");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire(60 * 60 * 1000L);
            }
        } catch (Exception ignored) {
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START;
        if (ACTION_STOP.equals(action) || activeCount.get() <= 0) {
            stopForeground(true);
            stopSelf();
            return START_NOT_STICKY;
        }

        String title = intent != null ? intent.getStringExtra(EXTRA_TITLE) : "Downloading...";
        int percent = intent != null ? intent.getIntExtra(EXTRA_PERCENT, 0) : 0;
        Notification notification = buildNotification(title, percent);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
        return START_STICKY;
    }

    private Notification buildNotification(String filename, int percent) {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
            ? PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            : PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent pendingIntent = PendingIntent.getActivity(this, 0, openIntent, piFlags);

        int count = Math.max(1, activeCount.get());
        String contentTitle = count > 1
            ? "Tayyar (" + count + " active downloads)"
            : "Tayyar — " + (filename != null ? filename : "Downloading...");
        String contentText = percent > 0 ? (percent + "% completed") : "Downloading in background...";

        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(contentTitle)
            .setContentText(contentText)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setProgress(100, percent, percent <= 0)
            .setContentIntent(pendingIntent)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build();
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Tayyar Background Downloads",
                NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Keeps downloads running when Tayyar is in the background");
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) {
                manager.createNotificationChannel(channel);
            }
        }
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // Keep service alive while downloads are active
        if (activeCount.get() <= 0) {
            stopSelf();
        }
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Exception ignored) {
        }
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
