package bot.grok.pult;

/**
 * Actions the host app agrees to perform for Пульт.
 * Return a result with exitCode 0 on success. Throw or return a non-zero
 * exit code when the user has not granted the permission that action needs.
 */
public interface PultActions {
    PultResult execute(String type, String payloadJson) throws Exception;

    final class PultResult {
        public final int exitCode;
        public final String stdout;
        public final String stderr;
        public final String payloadJson;

        public PultResult(int exitCode, String stdout, String stderr, String payloadJson) {
            this.exitCode = exitCode;
            this.stdout = stdout == null ? "" : stdout;
            this.stderr = stderr == null ? "" : stderr;
            this.payloadJson = payloadJson == null ? "{}" : payloadJson;
        }

        public static PultResult ok(String stdout) {
            return new PultResult(0, stdout, "", "{}");
        }

        public static PultResult fail(String stderr) {
            return new PultResult(1, "", stderr, "{}");
        }
    }
}
