# Experimental JTOpen word break bridge

JTOpen exposes `BidiConversionProperties.setBidiWordBreak`, but not a JDBC
connection property for it. The optional Java agent enables that API flag on
conversion-property objects inside one dedicated Mapepire JVM. It does not
replace JTOpen files or modify other JVMs. Disabling the setting starts the next
operation without the agent. This is a test bridge, not an upstream JDBC feature.

The extension uploads the packaged agent to an operation-specific temporary
IBM i directory, starts Mapepire over SSH with `-javaagent`, and removes the
helper after closing the job. Even connections configured for Mapepire Server
use a separate SSH single process for this option. Normal operations without
word break retain their configured route. Source and archive restore have
independent settings, initially off unless explicitly inherited from source.

The agent verifies the flag during JVM startup. If the driver's conversion API
is incompatible, startup fails before any source operation runs. It depends on
the ASM library already present in the bundled Mapepire jar. The prebuilt agent
targets Java 8; no compiler is needed on IBM i.

Rebuild the agent with `npm run build:bidi-word-break` using a local JDK and the
existing npm dependencies. Commit the Java source and the generated
`resources/bidi-word-break-agent.jar` together. Webpack copies the jar to `dist`;
the VSIX includes that copy.

Run the real-driver regression from the repository root (replace the two jar
paths with installed Mapepire and JTOpen jars):

```sh
java -javaagent:resources/bidi-word-break-agent.jar \
  -cp 'MAPEPIRE_JAR:JTOPEN_JAR' \
  tools/bidi-word-break/WordBreakRegression.java
```

This source-launch command needs Java 11 or later locally. It verifies the SEU
reference with numeric ordering off and on, without explicitly enabling word
break in the test: the actual packaged agent must enable it. Without the agent,
the test must fail. It checks logical output and exact 120-byte source-record
preservation; visual compatibility in VS Code and an emulator still needs live
validation. Only Hebrew reference data has been checked so far.

## Known display limitations

Matching VS Code and 5250 emulator appearance is not guaranteed for every
mixed-direction string. Visual-to-logical conversion can be ambiguous, and
the selected conversion options also affect the result. This does not establish
that every remaining mismatch is unavoidable.

Word break improved the tested Hebrew bracket grouping, but signed-number
placement still differed between VS Code and the emulator. A successful
read/save round trip does not prove matching visual appearance. Check brackets,
punctuation and signed numbers in both editors before relying on this option.
Only Hebrew has been tested. Broader conversion alternatives are deferred to a
future update.
