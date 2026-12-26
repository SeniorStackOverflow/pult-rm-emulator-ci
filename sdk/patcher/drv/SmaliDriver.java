import brut.androlib.src.SmaliBuilder;
import com.android.tools.smali.dexlib2.Opcodes;
import com.android.tools.smali.dexlib2.writer.builder.DexBuilder;
import com.android.tools.smali.dexlib2.writer.io.FileDataStore;
import java.io.File;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.stream.Collectors;
import java.util.stream.Stream;

public class SmaliDriver {
    public static void main(String[] args) throws Exception {
        if (args.length < 2) {
            throw new IllegalArgumentException("Usage: SmaliDriver <smaliDir> <outDex> [api]");
        }
        File smaliDir = new File(args[0]);
        File outDex = new File(args[1]);
        int api = 28;
        if (args.length >= 3) {
            try {
                api = Math.max(14, Math.min(35, Integer.parseInt(args[2])));
            } catch (NumberFormatException ignored) {
                api = 28;
            }
        }
        DexBuilder dexBuilder = new DexBuilder(new Opcodes(api, -1));
        SmaliBuilder smaliBuilder = new SmaliBuilder(smaliDir, api);
        Path root = smaliDir.toPath();
        List<String> relFiles;
        try (Stream<Path> walk = Files.walk(root)) {
            relFiles = walk
                .filter(p -> Files.isRegularFile(p) && p.toString().endsWith(".smali"))
                .map(p -> root.relativize(p).toString().replace(File.separatorChar, '/'))
                .sorted()
                .collect(Collectors.toList());
        }
        for (String rel : relFiles) {
            smaliBuilder.buildFile(rel, dexBuilder);
        }
        File parent = outDex.getParentFile();
        if (parent != null && !parent.exists()) {
            parent.mkdirs();
        }
        dexBuilder.writeTo(new FileDataStore(outDex));
        System.out.println("smali ok: " + relFiles.size() + " files -> " + outDex.getName() + " (api " + api + ")");
    }
}
