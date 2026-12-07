import com.ibm.as400.access.AS400BidiTransform;
import com.ibm.as400.access.BidiConversionProperties;

/** Run against a JTOpen jar, with and without the agent, to exercise the actual bridge. */
class WordBreakRegression {
    private static final String REFERENCE = "616140C29981839285A3A27A40C1C2C340BA5554466240F1F2F3BB40C05546546940F4F5F6D040C4C5C640F4F5F6F7F8F9";
    private static final String LOGICAL = "// Brackets: ABC [עולם 123] {שלום 456} DEF 456789";
    public static void main(String[] args) throws Exception {
        byte[] bytes = new byte[REFERENCE.length() / 2];
        for (int i = 0; i < bytes.length; i++) bytes[i] = (byte) Integer.parseInt(REFERENCE.substring(i * 2, i * 2 + 2), 16);
        String stored = new String(bytes, "Cp424");
        while (stored.length() < 120) stored += " ";
        for (boolean numeric : new boolean[] { false, true }) {
            BidiConversionProperties properties = new BidiConversionProperties();
            if (!properties.isBidiWordBreak()) throw new AssertionError("The JVM agent did not enable word break.");
            properties.setBidiStringType(5);
            properties.setBidiImplicitReordering(true);
            properties.setBidiNumericOrderingRoundTrip(numeric);
            AS400BidiTransform transform = new AS400BidiTransform(424);
            transform.setBidiConversionProperties(properties);
            String read = transform.toJavaLayout(stored).trim();
            if (!LOGICAL.equals(read)) throw new AssertionError("Incorrect SEU reference read: " + read);
            String written = transform.toAS400Layout(read);
            while (written.length() < 120) written += " ";
            if (!stored.equals(written)) throw new AssertionError("SEU reference bytes changed after saving.");
        }
        System.out.println("PASS: real agent enables word break; SEU reference reads correctly and saves byte-for-byte, with numeric ordering off and on.");
    }
}
