package xyz.astrikos.parkpatrol;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.SystemClock;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.lang.ref.WeakReference;

/**
 * The device side of the USB dock (automatic handover to the laptop).
 *
 *   "dock" event  the laptop sent a dock key (DockReceiver) — the web code
 *                 (src/guard/cable/dock.ts) then syncs through the cable
 *   "usb" event   the USB cable was plugged in / pulled out (so the app can say
 *                 "Cable connected — waiting for the laptop…")
 *   usbState()    the cable's current state
 *
 * A dock request that arrives while the app is closed or in the background is
 * kept for two minutes and delivered when the app comes to the front (the
 * laptop also brings it to the front).
 */
@CapacitorPlugin(name = "Dock")
public class DockPlugin extends Plugin {

    static final class Request {
        final String key;
        final int port;
        final String hub;
        final long at = SystemClock.elapsedRealtime();

        Request(String key, int port, String hub) {
            this.key = key;
            this.port = port;
            this.hub = hub;
        }
    }

    private static final long KEEP_MS = 120_000;
    private static final String USB_STATE = "android.hardware.usb.action.USB_STATE";
    private static volatile Request pending;
    private static WeakReference<DockPlugin> current = new WeakReference<>(null);

    private BroadcastReceiver usbReceiver;
    private Boolean lastConnected;

    static void offer(Request r) {
        pending = r;
        DockPlugin p = current.get();
        if (p != null && p.getActivity() != null) p.getActivity().runOnUiThread(p::deliver);
    }

    @Override
    public void load() {
        current = new WeakReference<>(this);
        usbReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                boolean connected = intent.getBooleanExtra("connected", false);
                if (lastConnected != null && lastConnected == connected) return;
                lastConnected = connected;
                notifyListeners("usb", usbObject(intent));
            }
        };
        Intent sticky = ContextCompat.registerReceiver(getContext(), usbReceiver, new IntentFilter(USB_STATE), ContextCompat.RECEIVER_NOT_EXPORTED);
        if (sticky != null) lastConnected = sticky.getBooleanExtra("connected", false);
        deliver();
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        current = new WeakReference<>(this);
        deliver();
    }

    @Override
    protected void handleOnDestroy() {
        try {
            if (usbReceiver != null) getContext().unregisterReceiver(usbReceiver);
        } catch (IllegalArgumentException ignored) {
            // not registered
        }
        super.handleOnDestroy();
    }

    private void deliver() {
        Request r = pending;
        if (r == null) return;
        if (SystemClock.elapsedRealtime() - r.at > KEEP_MS) {
            pending = null;
            return;
        }
        pending = null;
        JSObject o = new JSObject();
        o.put("key", r.key);
        o.put("port", r.port);
        o.put("hub", r.hub);
        // Retained until the web code has registered its listener (it may still be starting).
        notifyListeners("dock", o, true);
    }

    private static JSObject usbObject(Intent i) {
        JSObject o = new JSObject();
        o.put("connected", i != null && i.getBooleanExtra("connected", false));
        o.put("configured", i != null && i.getBooleanExtra("configured", false));
        o.put("debugging", i != null && i.getBooleanExtra("adb", false));
        o.put("fileTransfer", i != null && i.getBooleanExtra("mtp", false));
        return o;
    }

    @PluginMethod
    public void usbState(PluginCall call) {
        Intent sticky = ContextCompat.registerReceiver(getContext(), null, new IntentFilter(USB_STATE), ContextCompat.RECEIVER_NOT_EXPORTED);
        call.resolve(usbObject(sticky));
    }

    /**
     * Device health for the laptop's fleet view and the guard's warnings:
     * free / total storage (the app's data partition — where tickets and photos
     * live) and the battery (level, temperature, charging). No permission needed.
     */
    @PluginMethod
    public void health(PluginCall call) {
        JSObject o = new JSObject();
        try {
            android.os.StatFs fs = new android.os.StatFs(getContext().getFilesDir().getAbsolutePath());
            o.put("storageFree", fs.getAvailableBytes());
            o.put("storageTotal", fs.getTotalBytes());
        } catch (Exception ignored) {
        }
        Intent b = ContextCompat.registerReceiver(getContext(), null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED), ContextCompat.RECEIVER_NOT_EXPORTED);
        if (b != null) {
            int level = b.getIntExtra(android.os.BatteryManager.EXTRA_LEVEL, -1);
            int scale = b.getIntExtra(android.os.BatteryManager.EXTRA_SCALE, -1);
            int temp = b.getIntExtra(android.os.BatteryManager.EXTRA_TEMPERATURE, Integer.MIN_VALUE);
            int status = b.getIntExtra(android.os.BatteryManager.EXTRA_STATUS, -1);
            if (level >= 0 && scale > 0) o.put("batteryPct", Math.round(level * 100f / scale));
            if (temp != Integer.MIN_VALUE) o.put("batteryTempC", temp / 10.0);
            o.put("charging", status == android.os.BatteryManager.BATTERY_STATUS_CHARGING || status == android.os.BatteryManager.BATTERY_STATUS_FULL);
        }
        o.put("model", android.os.Build.MANUFACTURER + " " + android.os.Build.MODEL);
        o.put("android", android.os.Build.VERSION.RELEASE);
        call.resolve(o);
    }
}
