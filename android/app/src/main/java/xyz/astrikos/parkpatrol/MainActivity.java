package xyz.astrikos.parkpatrol;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Local plugins: ticket pictures for the USB-cable handover, the fine printer
        // (Bluetooth or the SUNMI built-in printer), and the automatic USB dock.
        registerPlugin(CableSaverPlugin.class);
        registerPlugin(FinePrinterPlugin.class);
        registerPlugin(DockPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
