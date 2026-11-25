package xyz.astrikos.parkpatrol;

import android.content.Context;
import android.os.Build;
import android.os.RemoteException;

import com.sunmi.peripheral.printer.InnerPrinterCallback;
import com.sunmi.peripheral.printer.InnerPrinterException;
import com.sunmi.peripheral.printer.InnerPrinterManager;
import com.sunmi.peripheral.printer.InnerResultCallback;
import com.sunmi.peripheral.printer.SunmiPrinterService;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * The printer built into SUNMI handhelds (V2, V2s, V3, V3e …), reached through
 * SUNMI's own print service (package woyou.aidlservice.jiuiv5) with SUNMI's
 * official library (com.sunmi:printerlibrary). No Bluetooth: the app talks to
 * the printer inside the device, so it works with Bluetooth switched off.
 *
 * The notice arrives as the same ESC/POS raster bytes the Bluetooth printers
 * get (src/guard/print/escpos.ts), so it prints identically. It is sent in
 * SUNMI's "transaction" mode, which reports whether the paper actually came
 * out (out of paper, cover open, overheated …) instead of failing silently.
 *
 * On any other phone the service does not exist: available() is false and the
 * app hides this option.
 */
final class SunmiPrinter {

    private static final long BIND_WAIT_MS = 3000;
    private static final long PRINT_WAIT_MS = 30000;

    private final Context context;
    private volatile SunmiPrinterService service;
    private volatile boolean bindAttempted;
    private volatile boolean serviceMissing;
    private final CountDownLatch bound = new CountDownLatch(1);

    private final InnerPrinterCallback callback = new InnerPrinterCallback() {
        @Override
        protected void onConnected(SunmiPrinterService s) {
            service = s;
            bound.countDown();
        }

        @Override
        protected void onDisconnected() {
            service = null;
        }
    };

    SunmiPrinter(Context context) {
        this.context = context.getApplicationContext();
    }

    static boolean isSunmiDevice() {
        return "SUNMI".equalsIgnoreCase(Build.MANUFACTURER) || "SUNMI".equalsIgnoreCase(Build.BRAND);
    }

    /** Bind once (on app start); harmless on phones without the service. */
    synchronized void bind() {
        if (bindAttempted && (service != null || serviceMissing)) return;
        bindAttempted = true;
        try {
            boolean ok = InnerPrinterManager.getInstance().bindService(context, callback);
            if (!ok) {
                serviceMissing = true;
                bound.countDown();
            }
        } catch (InnerPrinterException | RuntimeException e) {
            serviceMissing = true;
            bound.countDown();
        }
    }

    void unbind() {
        try {
            if (service != null) InnerPrinterManager.getInstance().unBindService(context, callback);
        } catch (InnerPrinterException | RuntimeException ignored) {
            // already gone
        }
        service = null;
    }

    /** The service, waiting briefly for the first bind; null when this device has none. */
    private SunmiPrinterService await() {
        if (service != null) return service;
        if (serviceMissing) return null;
        bind();
        try {
            bound.await(BIND_WAIT_MS, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        return service;
    }

    /** What the printer is doing now, in words the guard understands (null = ready). */
    static String stateProblem(int state) {
        switch (state) {
            case 1:
                return null; // normal
            case 2:
                return "The printer is starting up — wait a moment and try again";
            case 3:
                return "The printer is not responding — restart the device";
            case 4:
                return "The printer is out of paper — load a new 58 mm roll";
            case 5:
                return "The printer is too hot — wait a minute and try again";
            case 6:
                return "The printer cover is open — close it";
            case 7:
                return "The paper cutter is jammed";
            case 8:
                return "The paper cutter is jammed";
            case 9:
                return "The paper is not the right type (black mark)";
            case 505:
                return "This device has no built-in printer";
            case 507:
                return "The printer needs a firmware update (SUNMI service)";
            default:
                return null; // unknown codes: let the print attempt report
        }
    }

    static final class Status {
        final boolean available;
        final boolean sunmiDevice;
        final String model;
        final int state;
        final String problem;
        final int paperMm;

        Status(boolean available, boolean sunmiDevice, String model, int state, String problem, int paperMm) {
            this.available = available;
            this.sunmiDevice = sunmiDevice;
            this.model = model;
            this.state = state;
            this.problem = problem;
            this.paperMm = paperMm;
        }
    }

    Status status() {
        SunmiPrinterService s = await();
        boolean sunmi = isSunmiDevice();
        if (s == null) return new Status(false, sunmi, null, -1, sunmi ? "The SUNMI print service is not answering — restart the device" : "Not a SUNMI device", 0);
        String model = null;
        int state = -1;
        int paper = 0;
        try {
            if (!InnerPrinterManager.getInstance().hasPrinter(s)) return new Status(false, sunmi, null, 505, stateProblem(505), 0);
        } catch (InnerPrinterException | RuntimeException ignored) {
            // older service without the check: carry on
        }
        try {
            model = s.getPrinterModal();
        } catch (RemoteException | RuntimeException ignored) {
            // optional
        }
        try {
            state = s.updatePrinterState();
        } catch (RemoteException | RuntimeException ignored) {
            // optional
        }
        try {
            int p = s.getPrinterPaper(); // 1 = 58 mm, 2 = 80 mm
            paper = p == 2 ? 80 : p == 1 ? 58 : 0;
        } catch (RemoteException | RuntimeException ignored) {
            // older service
        }
        return new Status(true, sunmi, model, state, stateProblem(state), paper);
    }

    /** Print ESC/POS bytes and wait for the printer's own result. Throws with a guard-readable message. */
    void print(byte[] escpos) throws Exception {
        SunmiPrinterService s = await();
        if (s == null) throw new Exception(isSunmiDevice() ? "The SUNMI print service is not answering — restart the device and try again" : "This is not a SUNMI device — choose another way to print in Settings");
        int state = -1;
        try {
            state = s.updatePrinterState();
        } catch (RemoteException | RuntimeException ignored) {
            // carry on; the print result will tell
        }
        String problem = stateProblem(state);
        if (problem != null) throw new Exception(problem);

        final CountDownLatch done = new CountDownLatch(1);
        final AtomicReference<String> error = new AtomicReference<>();
        InnerResultCallback result = new InnerResultCallback() {
            @Override
            public void onRunResult(boolean isSuccess) {
                if (!isSuccess && error.get() == null) error.set("The printer refused the notice");
            }

            @Override
            public void onReturnString(String value) {
                // not used
            }

            @Override
            public void onRaiseException(int code, String msg) {
                error.set(msg == null || msg.isEmpty() ? "Printer error " + code : msg);
                done.countDown();
            }

            @Override
            public void onPrintResult(int code, String msg) {
                // Transaction result: 0 = printed. Anything else carries the reason.
                if (code != 0) error.set(msg == null || msg.isEmpty() ? "The notice did not print (code " + code + ")" : msg);
                done.countDown();
            }
        };
        s.enterPrinterBuffer(true);
        s.printerInit(null);
        s.sendRAWData(escpos, null);
        s.lineWrap(3, null);
        s.exitPrinterBufferWithCallback(true, result);
        if (!done.await(PRINT_WAIT_MS, TimeUnit.MILLISECONDS)) throw new Exception("The printer did not finish — check the paper and try again");
        if (error.get() != null) {
            // The state usually says it more plainly (e.g. ran out of paper mid-notice).
            try {
                String later = stateProblem(s.updatePrinterState());
                if (later != null) throw new Exception(later);
            } catch (RemoteException | RuntimeException ignored) {
                // fall through to the printer's own message
            }
            throw new Exception(error.get());
        }
    }
}
