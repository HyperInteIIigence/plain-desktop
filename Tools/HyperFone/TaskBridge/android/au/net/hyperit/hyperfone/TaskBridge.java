package au.net.hyperit.hyperfone;

import android.app.ActivityOptions;
import android.content.ComponentName;
import android.graphics.Bitmap;
import android.graphics.ColorSpace;
import android.hardware.HardwareBuffer;
import android.os.Bundle;
import android.os.IBinder;
import java.io.FileOutputStream;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.util.List;

/**
 * HyperFone TaskBridge: a non-root, opt-in Android task adapter.
 * Run with the existing authorised ADB shell, never as an installed/privileged APK.
 *
 * Listing, activation and snapshots are independent Binder operations; permission
 * denials are explicit. No hidden-API exemption, root, shell UID spoofing or fallback
 * that relaunches an app in place of the requested existing task.
 */
public final class TaskBridge {
    private TaskBridge() { }

    private static Object service() throws Exception {
        Class<?> serviceManager = Class.forName("android.os.ServiceManager");
        IBinder binder = (IBinder) serviceManager.getMethod("getService", String.class)
                .invoke(null, "activity_task");
        if (binder == null) throw new IllegalStateException("activity_task binder unavailable");
        Class<?> stub = Class.forName("android.app.IActivityTaskManager$Stub");
        return stub.getMethod("asInterface", IBinder.class).invoke(null, binder);
    }

    private static Method method(Object target, String name, int arity) {
        // Reflect on Android's public AIDL interface, never the private
        // generated Binder Proxy class (whose visibility varies by OEM).
        for (Method method : interfaceMethods()) {
            if (method.getName().equals(name) && method.getParameterTypes().length == arity)
                return method;
        }
        throw new IllegalStateException("Android service method unavailable: " + name + "/" + arity);
    }

    private static Method[] interfaceMethods() {
        try {
            return Class.forName("android.app.IActivityTaskManager").getMethods();
        } catch (ClassNotFoundException e) {
            throw new IllegalStateException("Android ActivityTaskManager AIDL unavailable", e);
        }
    }

    private static Object field(Object obj, String name) {
        if (obj == null) return null;
        try {
            return obj.getClass().getField(name).get(obj);
        } catch (Exception ignored) {
            return null;
        }
    }

    private static Object invoke0(Object obj, String name) {
        if (obj == null) return null;
        try {
            return obj.getClass().getMethod(name).invoke(obj);
        } catch (Exception ignored) {
            return null;
        }
    }

    private static int integer(Object o, int otherwise) {
        return o instanceof Number ? ((Number) o).intValue() : otherwise;
    }

    private static String safe(Object value) {
        return value == null ? "" : String.valueOf(value)
                .replace('\t', ' ').replace('\r', ' ').replace('\n', ' ');
    }

    private static void list(Object atm, int limit) throws Exception {
        Object result = method(atm, "getRecentTasks", 3).invoke(atm, limit, 0, 0);
        if (result == null) throw new IllegalStateException("Android returned no task list");
        @SuppressWarnings("unchecked")
        List<Object> tasks = (List<Object>) result.getClass().getMethod("getList").invoke(result);
        if (tasks == null) throw new IllegalStateException("Android returned a null task list");
        System.out.println("TASKBRIDGE\t1");
        for (Object task : tasks) {
            int id = integer(field(task, "taskId"), integer(field(task, "id"), -1));
            if (id < 0) continue;
            int display = integer(field(task, "displayId"), integer(invoke0(task, "getDisplayId"), -1));
            ComponentName component = (ComponentName) field(task, "baseActivity");
            if (component == null) component = (ComponentName) field(task, "topActivity");
            Object intent = field(task, "baseIntent");
            if (component == null && intent != null) {
                Object candidate = invoke0(intent, "getComponent");
                if (candidate instanceof ComponentName) component = (ComponentName) candidate;
            }
            String pkg = component == null ? "" : component.getPackageName();
            String name = component == null ? "" : component.flattenToShortString();
            Object description = field(task, "taskDescription");
            String label = safe(invoke0(description, "getLabel"));
            if (label.isEmpty()) label = pkg;
            int activityType = integer(invoke0(task, "getActivityType"), 0);
            String line = "TASK\t" + id + "\t" + display + "\t" + safe(pkg)
                    + "\t" + safe(name) + "\t" + safe(label) + "\t" + activityType;
            System.out.println(line);
        }
    }

    private static void activate(Object atm, int taskId, int display) throws Exception {
        if (taskId <= 0 || display < 0) throw new IllegalArgumentException("Invalid task/display ID");
        ActivityOptions options = ActivityOptions.makeBasic();
        options.setLaunchDisplayId(display);
        Bundle bundle = options.toBundle();
        Object result = method(atm, "startActivityFromRecents", 2).invoke(atm, taskId, bundle);
        int status = integer(result, -999);
        if (status < 0) throw new IllegalStateException("Android task activation rejected: " + status);
        System.out.println("ACTIVATED\t" + taskId + "\t" + display + "\t" + status);
    }

    private static void snapshot(Object atm, int taskId, String path) throws Exception {
        if (taskId <= 0 || !path.startsWith("/data/local/tmp/hyperfone-taskbridge-")
                || !path.endsWith(".png"))
            throw new IllegalArgumentException("Invalid snapshot request");
        // AOSP has used both two- and three-argument forms of getTaskSnapshot.
        Method method = null;
        for (Method candidate : interfaceMethods()) {
            if (candidate.getName().equals("getTaskSnapshot")) {
                int n = candidate.getParameterTypes().length;
                if (n == 2 || n == 3) { method = candidate; break; }
            }
        }
        if (method == null) throw new UnsupportedOperationException("Task snapshots unavailable");
        Object result = method.getParameterTypes().length == 3
                ? method.invoke(atm, taskId, false, false) : method.invoke(atm, taskId, false);
        if (result == null) throw new IllegalStateException("Android has no snapshot for task " + taskId);
        Object source = invoke0(result, "getHardwareBuffer");
        if (!(source instanceof HardwareBuffer))
            throw new UnsupportedOperationException("Snapshot has no accessible hardware buffer");
        HardwareBuffer hardware = (HardwareBuffer) source;
        try {
            Object rawColor = invoke0(result, "getColorSpace");
            ColorSpace cs = rawColor instanceof ColorSpace
                    ? (ColorSpace) rawColor : ColorSpace.get(ColorSpace.Named.SRGB);
            Bitmap bitmap = Bitmap.wrapHardwareBuffer(hardware, cs);
            if (bitmap == null) throw new IllegalStateException("Protected or inaccessible snapshot buffer");
            try {
                Bitmap readable = bitmap.copy(Bitmap.Config.ARGB_8888, false);
                if (readable == null) throw new IllegalStateException("Snapshot copy unavailable");
                try {
                    try (FileOutputStream output = new FileOutputStream(path)) {
                        if (!readable.compress(Bitmap.CompressFormat.PNG, 85, output))
                            throw new IllegalStateException("Snapshot PNG encoding failed");
                    }
                } finally { readable.recycle(); }
            } finally { bitmap.recycle(); }
        } finally { hardware.close(); }
        System.out.println("SNAPSHOT\t" + taskId + "\t" + path);
    }

    public static void main(String[] args) {
        try {
            if (args.length == 0) throw new IllegalArgumentException("Usage: list [max] | activate <id> <display> | snapshot <id> <path>");
            Object atm = service();
            switch (args[0]) {
                case "list":
                    list(atm, args.length > 1 ? Math.min(64, Math.max(1, Integer.parseInt(args[1]))) : 32);
                    break;
                case "activate":
                    if (args.length != 3) throw new IllegalArgumentException("activate requires task ID and display ID");
                    activate(atm, Integer.parseInt(args[1]), Integer.parseInt(args[2]));
                    break;
                case "snapshot":
                    if (args.length != 3) throw new IllegalArgumentException("snapshot requires task ID and safe output path");
                    snapshot(atm, Integer.parseInt(args[1]), args[2]);
                    break;
                default: throw new IllegalArgumentException("Unknown command: " + args[0]);
            }
        } catch (Throwable t) {
            if (t instanceof InvocationTargetException && ((InvocationTargetException) t).getCause() != null)
                t = ((InvocationTargetException) t).getCause();
            System.err.println("TASKBRIDGE_ERROR\t" + t.getClass().getSimpleName() + "\t" + safe(t.getMessage()));
            System.exit(2);
        }
    }
}
