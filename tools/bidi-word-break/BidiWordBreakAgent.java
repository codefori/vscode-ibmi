package codefori.bidi;

import java.lang.instrument.ClassFileTransformer;
import java.lang.instrument.Instrumentation;
import java.security.ProtectionDomain;
import org.objectweb.asm.ClassReader;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.ClassWriter;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;

/** Experimental, process-scoped bridge to JTOpen's conversion API. */
public final class BidiWordBreakAgent {
    private static final String TARGET = "com/ibm/as400/access/BidiConversionProperties";

    public static void premain(String arguments, Instrumentation instrumentation) {
        try {
            enable(instrumentation);
        } catch (Throwable failure) {
            System.err.println("Code for IBM i: word break helper could not start: " + failure);
            System.exit(1);
        }
    }

    private static void enable(Instrumentation instrumentation) throws Exception {
        instrumentation.addTransformer(new ClassFileTransformer() {
            public byte[] transform(ClassLoader loader, String name, Class<?> redefining,
                                    ProtectionDomain domain, byte[] bytes) {
                if (!TARGET.equals(name)) return null;
                ClassReader reader = new ClassReader(bytes);
                ClassWriter writer = new ClassWriter(0);
                reader.accept(new ClassVisitor(Opcodes.ASM9, writer) {
                    public MethodVisitor visitMethod(int access, String name, String descriptor,
                                                     String signature, String[] exceptions) {
                        MethodVisitor method = super.visitMethod(access, name, descriptor, signature, exceptions);
                        if (!"<init>".equals(name)) return method;
                        return new MethodVisitor(Opcodes.ASM9, method) {
                            public void visitInsn(int opcode) {
                                if (opcode == Opcodes.RETURN) {
                                    super.visitVarInsn(Opcodes.ALOAD, 0);
                                    super.visitInsn(Opcodes.ICONST_1);
                                    super.visitMethodInsn(Opcodes.INVOKEVIRTUAL, TARGET, "setBidiWordBreak", "(Z)V", false);
                                }
                                super.visitInsn(opcode);
                            }
                            public void visitMaxs(int stack, int locals) {
                                super.visitMaxs(Math.max(stack, 2), locals);
                            }
                        };
                    }
                }, 0);
                return writer.toByteArray();
            }
        });

        // Abort JVM startup if this driver's conversion API cannot be enabled.
        Class<?> properties = Class.forName(TARGET.replace('/', '.'));
        Object instance = properties.getConstructor().newInstance();
        if (!Boolean.TRUE.equals(properties.getMethod("isBidiWordBreak").invoke(instance))) {
            throw new IllegalStateException("Code for IBM i could not enable JTOpen word break.");
        }
    }
}
