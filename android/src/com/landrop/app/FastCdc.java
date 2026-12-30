package com.landrop.app;

import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;

/**
 * Deterministic FastCDC (Content-Defined Chunking) matching desktop/src/fastcdc.js bit-for-bit.
 * Uses constant ~64 KB RAM regardless of file size.
 */
public class FastCdc {
    public static final long CHUNK_THRESHOLD = 1L * 1024 * 1024; // 1 MB
    public static final int MIN_CHUNK = 512 * 1024;              // 512 KB
    public static final int AVG_CHUNK = 1024 * 1024;             // 1 MB
    public static final int MAX_CHUNK = 4 * 1024 * 1024;         // 4 MB

    private static final long MASK_S = 0x001FFFFFL; // 21 bits
    private static final long MASK_L = 0x0007FFFFL; // 19 bits

    private static final long[] GEAR = new long[256];

    static {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            for (int i = 0; i < 256; i++) {
                md.reset();
                byte[] h = md.digest(("lanDrop-FastCDC-v1-" + i).getBytes(StandardCharsets.UTF_8));
                long v = ((h[0] & 0xFFL) << 24)
                        | ((h[1] & 0xFFL) << 16)
                        | ((h[2] & 0xFFL) << 8)
                        | (h[3] & 0xFFL);
                GEAR[i] = v & 0xFFFFFFFFL;
            }
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    public static class Chunk {
        public long offset;
        public int length;
        public String sha256;

        public Chunk(long offset, int length, String sha256) {
            this.offset = offset;
            this.length = length;
            this.sha256 = sha256;
        }
    }

    public static class Result {
        public final String sha256;
        public final long size;
        public final List<Chunk> chunks; // null if file < CHUNK_THRESHOLD and !forceChunks

        public Result(String sha256, long size, List<Chunk> chunks) {
            this.sha256 = sha256;
            this.size = size;
            this.chunks = chunks;
        }
    }

    public static Result hashAndChunk(InputStream in, long knownSize, boolean forceChunks) throws Exception {
        boolean wantChunks = forceChunks || knownSize >= CHUNK_THRESHOLD || knownSize < 0;
        MessageDigest fileHash = MessageDigest.getInstance("SHA-256");
        MessageDigest chunkHash = wantChunks ? MessageDigest.getInstance("SHA-256") : null;
        List<Chunk> chunks = wantChunks ? new ArrayList<>() : null;

        long chunkStart = 0;
        int chunkLen = 0;
        long fp = 0;
        long totalSize = 0;

        byte[] buf = new byte[65536];
        try (InputStream is = in) {
            int n;
            while ((n = is.read(buf)) > 0) {
                fileHash.update(buf, 0, n);
                totalSize += n;
                if (!wantChunks) continue;

                int pos = 0;
                while (pos < n) {
                    if (chunkLen < MIN_CHUNK) {
                        int skip = Math.min(MIN_CHUNK - chunkLen, n - pos);
                        chunkHash.update(buf, pos, skip);
                        chunkLen += skip;
                        pos += skip;
                        if (pos >= n) break;
                    }

                    int segStart = pos;
                    boolean cut = false;
                    while (pos < n) {
                        int b = buf[pos] & 0xFF;
                        fp = ((fp << 1) + GEAR[b]) & 0xFFFFFFFFL;
                        pos += 1;
                        chunkLen += 1;
                        long mask = (chunkLen < AVG_CHUNK) ? MASK_S : MASK_L;
                        if ((fp & mask) == 0 || chunkLen >= MAX_CHUNK) {
                            cut = true;
                            break;
                        }
                    }
                    if (pos > segStart) {
                        chunkHash.update(buf, segStart, pos - segStart);
                    }
                    if (cut) {
                        chunks.add(new Chunk(chunkStart, chunkLen, TransferClient.bytesToHex(chunkHash.digest())));
                        chunkHash.reset();
                        chunkStart += chunkLen;
                        chunkLen = 0;
                        fp = 0;
                    }
                }
            }
        }

        if (wantChunks && chunkLen > 0) {
            chunks.add(new Chunk(chunkStart, chunkLen, TransferClient.bytesToHex(chunkHash.digest())));
        }

        if (wantChunks && !forceChunks && totalSize < CHUNK_THRESHOLD) {
            chunks = null;
        }

        return new Result(TransferClient.bytesToHex(fileHash.digest()), totalSize, chunks);
    }
}
