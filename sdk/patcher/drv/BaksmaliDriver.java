import com.android.tools.smali.baksmali.Baksmali;
import com.android.tools.smali.baksmali.BaksmaliOptions;
import com.android.tools.smali.dexlib2.Opcodes;
import com.android.tools.smali.dexlib2.dexbacked.DexBackedDexFile;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.nio.file.Files;
import java.nio.file.Paths;

public class BaksmaliDriver {
    public static void main(String[] args) throws Exception {
        byte[] data = Files.readAllBytes(Paths.get(args[0]));
        int api = 28;
        if (args.length >= 3) {
            try {
                api = Math.max(14, Math.min(35, Integer.parseInt(args[2])));
            } catch (NumberFormatException ignored) {
                api = 28;
            }
        }
        DexBackedDexFile dex = DexBackedDexFile.fromInputStream(
                Opcodes.forApi(api), new ByteArrayInputStream(data));
        Baksmali.disassembleDexFile(dex, new File(args[1]), 1, new BaksmaliOptions());
        System.out.println("baksmali ok: " + dex.getClasses().size() + " classes (api " + api + ")");
    }
}
