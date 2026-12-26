import com.reandroid.arsc.chunk.PackageBlock;
import com.reandroid.arsc.chunk.TableBlock;
import com.reandroid.arsc.value.Entry;
import java.io.File;

/**
 * Adds or updates a single @xml/<name> entry in a compiled binary resources.arsc
 * using ARSCLib (bundled in APKEditor.jar), preserving every existing resource entry.
 */
public final class ArscXmlInjector {
    public static void main(String[] args) throws Exception {
        if (args.length < 4) {
            System.err.println("usage: ArscXmlInjector <in.arsc> <out.arsc> <res_name> <xml_path>");
            System.exit(2);
        }
        File inFile = new File(args[0]);
        File outFile = new File(args[1]);
        String resName = args[2];
        String xmlPath = args[3];

        TableBlock table = TableBlock.load(inFile);
        PackageBlock pkg = table.pickOne();
        if (pkg == null) {
            throw new IllegalStateException("resources.arsc has no PackageBlock");
        }
        Entry entry = pkg.getOrCreate("", "xml", resName);
        entry.setValueAsString(xmlPath);
        table.refreshFull();
        table.writeBytes(outFile);
        System.out.printf("0x%08x%n", entry.getResourceId());
    }
}
