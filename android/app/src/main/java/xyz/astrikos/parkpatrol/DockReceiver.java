package xyz.astrikos.parkpatrol;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Receives the laptop's "you are docked" message over the USB cable.
 *
 * The laptop (server/lib/dock.js) sends it with
 *   adb shell am broadcast -n xyz.astrikos.parkpatrol/.DockReceiver
 *       -a xyz.astrikos.parkpatrol.DOCK --es key <64 hex> --ei port 4357 --es hub <name>
 *
 * The manifest protects this receiver with android.permission.DUMP: the adb
 * shell holds it, ordinary apps cannot. So only a computer the guard allowed
 * for USB debugging can hand the app a dock key — another app on the device
 * cannot start a handover to itself.
 */
public class DockReceiver extends BroadcastReceiver {

    static final String ACTION = "xyz.astrikos.parkpatrol.DOCK";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !ACTION.equals(intent.getAction())) return;
        String key = intent.getStringExtra("key");
        int port = intent.getIntExtra("port", 4357);
        String hub = intent.getStringExtra("hub");
        if (key == null || !key.matches("[0-9a-f]{64}")) return;
        if (port < 1024 || port > 65535) return;
        DockPlugin.offer(new DockPlugin.Request(key, port, hub == null ? "Laptop" : hub.replaceAll("[^A-Za-z0-9 ._-]", "")));
    }
}
