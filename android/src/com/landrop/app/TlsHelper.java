package com.landrop.app;

import android.content.Context;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.security.spec.PKCS8EncodedKeySpec;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

public class TlsHelper {
    public final X509Certificate certificate;
    public final PrivateKey privateKey;
    public final String fingerprint;
    public final SSLContext serverSslContext;

    private TlsHelper(X509Certificate cert, PrivateKey key) throws Exception {
        this.certificate = cert;
        this.privateKey = key;
        this.fingerprint = computeFingerprint(cert.getEncoded());

        KeyStore ks = KeyStore.getInstance(KeyStore.getDefaultType());
        ks.load(null, null);
        ks.setKeyEntry("landrop", key, "landrop".toCharArray(), new Certificate[]{cert});

        KeyManagerFactory kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
        kmf.init(ks, "landrop".toCharArray());

        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(kmf.getKeyManagers(), null, new SecureRandom());
        this.serverSslContext = ctx;
    }

    public static TlsHelper loadOrCreate(Context ctx, String deviceId) throws Exception {
        File keyFile = new File(ctx.getFilesDir(), "landrop-key.der");
        File certFile = new File(ctx.getFilesDir(), "landrop-cert.der");
        if (keyFile.exists() && certFile.exists()) {
            byte[] keyBytes = readAll(keyFile);
            byte[] certBytes = readAll(certFile);
            PrivateKey priv = KeyFactory.getInstance("RSA").generatePrivate(new PKCS8EncodedKeySpec(keyBytes));
            X509Certificate cert = (X509Certificate) CertificateFactory.getInstance("X.509")
                    .generateCertificate(new ByteArrayInputStream(certBytes));
            return new TlsHelper(cert, priv);
        }

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("RSA");
        kpg.initialize(2048, new SecureRandom());
        KeyPair kp = kpg.generateKeyPair();

        byte[] certDer = buildSelfSignedX509("landrop-" + deviceId.substring(0, Math.min(8, deviceId.length())), kp);
        X509Certificate cert = (X509Certificate) CertificateFactory.getInstance("X.509")
                .generateCertificate(new ByteArrayInputStream(certDer));

        writeAll(keyFile, kp.getPrivate().getEncoded());
        writeAll(certFile, certDer);
        return new TlsHelper(cert, kp.getPrivate());
    }

    private static volatile SSLContext unpinnedClientContext;
    private static final java.util.concurrent.ConcurrentHashMap<String, SSLContext> pinnedClientContexts =
            new java.util.concurrent.ConcurrentHashMap<>();

    public static SSLContext createPinningClientSslContext(final String expectedFingerprint) throws Exception {
        if (expectedFingerprint == null || expectedFingerprint.isEmpty()) {
            if (unpinnedClientContext != null) return unpinnedClientContext;
            SSLContext sc = buildClientSslContext(null);
            unpinnedClientContext = sc;
            return sc;
        }
        String key = expectedFingerprint.toUpperCase(Locale.US);
        SSLContext cached = pinnedClientContexts.get(key);
        if (cached != null) return cached;
        SSLContext sc = buildClientSslContext(key);
        pinnedClientContexts.put(key, sc);
        return sc;
    }

    private static SSLContext buildClientSslContext(final String expectedFingerprint) throws Exception {
        TrustManager[] tm = new TrustManager[]{
                new X509TrustManager() {
                    @Override
                    public void checkClientTrusted(X509Certificate[] chain, String authType) {}

                    @Override
                    public void checkServerTrusted(X509Certificate[] chain, String authType)
                            throws java.security.cert.CertificateException {
                        if (chain == null || chain.length == 0) {
                            throw new java.security.cert.CertificateException("No peer certificate");
                        }
                        if (expectedFingerprint != null && !expectedFingerprint.isEmpty()) {
                            try {
                                String actual = computeFingerprint(chain[0].getEncoded());
                                if (!expectedFingerprint.equalsIgnoreCase(actual)) {
                                    throw new java.security.cert.CertificateException(
                                            "TLS fingerprint mismatch! Expected " + expectedFingerprint + ", got " + actual);
                                }
                            } catch (java.security.cert.CertificateException ce) {
                                throw ce;
                            } catch (Exception e) {
                                throw new java.security.cert.CertificateException(e);
                            }
                        }
                    }

                    @Override
                    public X509Certificate[] getAcceptedIssuers() {
                        return new X509Certificate[0];
                    }
                }
        };
        SSLContext sc = SSLContext.getInstance("TLS");
        sc.init(null, tm, new SecureRandom());
        return sc;
    }

    public static String computeFingerprint(byte[] certDer) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] digest = md.digest(certDer);
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < digest.length; i++) {
            if (i > 0 && i % 2 == 0) sb.append(':');
            sb.append(String.format(Locale.US, "%02X", digest[i] & 0xff));
        }
        return sb.toString();
    }

    // Minimal pure-Java ASN.1 DER X.509 v3 self-signed certificate builder (zero external dependencies)
    private static byte[] buildSelfSignedX509(String cn, KeyPair kp) throws Exception {
        byte[] sigAlg = derSeq(derOid("1.2.840.113549.1.1.11"), derNull());
        byte[] serialBytes = new byte[16];
        new SecureRandom().nextBytes(serialBytes);
        serialBytes[0] &= 0x7f;
        if (serialBytes[0] == 0) serialBytes[0] = 1;

        long now = System.currentTimeMillis();
        Date notBefore = new Date(now - 24L * 3600L * 1000L);
        Date notAfter = new Date(now + 10L * 365L * 24L * 3600L * 1000L);

        byte[] name = derSeq(
                derSet(derSeq(derOid("2.5.4.10"), derUtf8("LanDrop"))),
                derSet(derSeq(derOid("2.5.4.3"), derUtf8(cn)))
        );

        byte[] tbs = derSeq(
                derContext(0, derInt(BigInteger.valueOf(2))),
                derInt(new BigInteger(1, serialBytes)),
                sigAlg,
                name,
                derSeq(derGenTime(notBefore), derGenTime(notAfter)),
                name,
                kp.getPublic().getEncoded()
        );

        Signature sig = Signature.getInstance("SHA256withRSA");
        sig.initSign(kp.getPrivate());
        sig.update(tbs);
        byte[] sigBytes = sig.sign();

        return derSeq(tbs, sigAlg, derBitString(sigBytes));
    }

    private static byte[] derTag(int tag, byte[] content) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(tag);
        int len = content.length;
        if (len < 0x80) {
            out.write(len);
        } else {
            ByteArrayOutputStream lenBytes = new ByteArrayOutputStream();
            while (len > 0) {
                lenBytes.write(len & 0xff);
                len >>= 8;
            }
            byte[] lb = lenBytes.toByteArray();
            out.write(0x80 | lb.length);
            for (int i = lb.length - 1; i >= 0; i--) out.write(lb[i]);
        }
        out.write(content, 0, content.length);
        return out.toByteArray();
    }

    private static byte[] concat(byte[]... parts) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (byte[] p : parts) out.write(p, 0, p.length);
        return out.toByteArray();
    }

    private static byte[] derSeq(byte[]... items) { return derTag(0x30, concat(items)); }
    private static byte[] derSet(byte[]... items) { return derTag(0x31, concat(items)); }
    private static byte[] derContext(int n, byte[] content) { return derTag(0xa0 | n, content); }
    private static byte[] derInt(BigInteger v) { return derTag(0x02, v.toByteArray()); }
    private static byte[] derNull() { return new byte[]{0x05, 0x00}; }
    private static byte[] derUtf8(String s) { return derTag(0x0c, s.getBytes(StandardCharsets.UTF_8)); }

    private static byte[] derBitString(byte[] bytes) {
        byte[] out = new byte[bytes.length + 1];
        out[0] = 0x00;
        System.arraycopy(bytes, 0, out, 1, bytes.length);
        return derTag(0x03, out);
    }

    private static byte[] derGenTime(Date d) {
        SimpleDateFormat fmt = new SimpleDateFormat("yyyyMMddHHmmss'Z'", Locale.US);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        return derTag(0x18, fmt.format(d).getBytes(StandardCharsets.US_ASCII));
    }

    private static byte[] derOid(String oid) {
        String[] parts = oid.split("\\.");
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(Integer.parseInt(parts[0]) * 40 + Integer.parseInt(parts[1]));
        for (int i = 2; i < parts.length; i++) {
            int val = Integer.parseInt(parts[i]);
            byte[] buf = new byte[5];
            int idx = 4;
            buf[idx] = (byte) (val & 0x7f);
            val >>= 7;
            while (val > 0) {
                buf[--idx] = (byte) ((val & 0x7f) | 0x80);
                val >>= 7;
            }
            out.write(buf, idx, 5 - idx);
        }
        return derTag(0x06, out.toByteArray());
    }

    private static byte[] readAll(File f) throws Exception {
        try (FileInputStream fis = new FileInputStream(f)) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = fis.read(buf)) > 0) bos.write(buf, 0, n);
            return bos.toByteArray();
        }
    }

    private static void writeAll(File f, byte[] data) throws Exception {
        try (FileOutputStream fos = new FileOutputStream(f)) {
            fos.write(data);
        }
    }
}
