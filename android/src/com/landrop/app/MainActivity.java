package com.landrop.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.text.InputType;
import android.view.DragEvent;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.AdapterView;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends Activity implements LanDropService.UiListener {
    private static final int REQ_PICK_FOLDER = 1001;
    private static final int REQ_PICK_FILES = 1002;
    private static final int REQ_PICK_POOL_FOLDER = 1003;

    private LanDropService service;
    private boolean bound = false;
    private final ExecutorService bg = Executors.newCachedThreadPool();

    private TextView tvAddresses;
    private EditText etDeviceName;
    private Spinner spBindInterface;
    private final List<String> bindValues = new ArrayList<>();
    private boolean updatingSpinner = false;
    private TextView tvPin;
    private TextView tvDropFolder;
    private Switch swAutoAccept;
    private TextView tvPoolFolder;
    private TextView tvPoolStatus;
    private LinearLayout poolFilesContainer;
    private Switch swPoolSync;
    private LinearLayout peersContainer;
    private TextView tvSelectedPeer;
    private TextView tvProgressLabel;
    private ProgressBar progressBar;
    private TextView tvLog;
    private EditText etPeerHost;

    private List<DiscoveryManager.Peer> currentPeers = new ArrayList<>();
    private final Set<String> selectedPeerIds = new LinkedHashSet<>();
    private List<Uri> pendingSharedUris = new ArrayList<>();

    private final ServiceConnection conn = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName name, IBinder binder) {
            service = ((LanDropService.LocalBinder) binder).getService();
            bound = true;
            service.setUiListener(MainActivity.this);
            refreshUiFromService();
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            bound = false;
            service = null;
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(buildUi());

        Intent svcIntent = new Intent(this, LanDropService.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(svcIntent);
        } else {
            startService(svcIntent);
        }
        bindService(svcIntent, conn, Context.BIND_AUTO_CREATE);
        handleShareIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleShareIntent(intent);
    }

    @Override
    protected void onDestroy() {
        if (bound) {
            if (service != null) service.setUiListener(null);
            unbindService(conn);
            bound = false;
        }
        bg.shutdownNow();
        super.onDestroy();
    }

    private List<DiscoveryManager.Peer> getSelectedPairedPeers() {
        List<DiscoveryManager.Peer> out = new ArrayList<>();
        for (DiscoveryManager.Peer p : currentPeers) {
            if (p.trusted && selectedPeerIds.contains(p.deviceId)) out.add(p);
        }
        return out;
    }

    private void updateSelectedSummary() {
        List<DiscoveryManager.Peer> sel = getSelectedPairedPeers();
        if (sel.isEmpty()) {
            tvSelectedPeer.setText("Select one or more paired devices above, then drop or pick files");
        } else if (sel.size() == 1) {
            tvSelectedPeer.setText("Target: " + sel.get(0).name + " (" + sel.get(0).host + ")");
        } else {
            StringBuilder sb = new StringBuilder("Targets (" + sel.size() + "): ");
            for (int i = 0; i < sel.size(); i++) {
                if (i > 0) sb.append(", ");
                sb.append(sel.get(i).name);
            }
            tvSelectedPeer.setText(sb.toString());
        }
    }

    private void handleShareIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (u != null) uris.add(u);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        }
        if (!uris.isEmpty()) {
            pendingSharedUris = uris;
            List<DiscoveryManager.Peer> targets = getSelectedPairedPeers();
            if (!targets.isEmpty()) {
                sendUrisToPeers(targets, uris);
                pendingSharedUris = new ArrayList<>();
            } else {
                Toast.makeText(this, uris.size() + " shared file(s) ready — select device(s) and tap Send", Toast.LENGTH_LONG).show();
            }
        }
    }

    private View buildUi() {
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Color.parseColor("#0B0F17"));

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(16);
        root.setPadding(pad, dp(36), pad, dp(24));

        // Header
        TextView title = new TextView(this);
        title.setText("lanDrop  ·  TLS 1.3 Encrypted");
        title.setTextColor(Color.WHITE);
        title.setTextSize(20);
        title.setTypeface(null, Typeface.BOLD);
        root.addView(title);

        tvAddresses = new TextView(this);
        tvAddresses.setTextColor(Color.parseColor("#93C5FD"));
        tvAddresses.setTextSize(12);
        tvAddresses.setPadding(0, dp(4), 0, dp(10));
        root.addView(tvAddresses);

        // Card 0: Device Name & Bind Interface (All / Tailscale / LAN)
        LinearLayout bindCard = makeCard();
        bindCard.addView(makeSectionTitle("THIS DEVICE NAME"));
        LinearLayout nameRow = new LinearLayout(this);
        nameRow.setOrientation(LinearLayout.HORIZONTAL);
        etDeviceName = new EditText(this);
        etDeviceName.setHint("Device name");
        etDeviceName.setTextColor(Color.WHITE);
        etDeviceName.setHintTextColor(Color.parseColor("#64748B"));
        etDeviceName.setSingleLine(true);
        etDeviceName.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        Button btnSaveName = makeButton("Save", "#1E293B");
        btnSaveName.setOnClickListener(v -> {
            if (service == null) return;
            String newName = etDeviceName.getText().toString().trim();
            if (newName.isEmpty()) return;
            service.getConfig().setDeviceName(newName);
            if (service.getDiscovery() != null) {
                bg.execute(() -> service.getDiscovery().broadcastPresence());
            }
            Toast.makeText(this, "Renamed device to \"" + newName + "\"", Toast.LENGTH_SHORT).show();
        });
        nameRow.addView(etDeviceName);
        nameRow.addView(btnSaveName);
        bindCard.addView(nameRow);

        TextView bindTitle = makeSectionTitle("BIND INTERFACE (LOCAL / TAILSCALE)");
        bindTitle.setPadding(0, dp(10), 0, dp(4));
        bindCard.addView(bindTitle);
        spBindInterface = new Spinner(this);
        spBindInterface.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
            @Override
            public void onItemSelected(AdapterView<?> parent, View view, int pos, long id) {
                if (updatingSpinner || service == null || pos < 0 || pos >= bindValues.size()) return;
                String chosen = bindValues.get(pos);
                if (!chosen.equals(service.getConfig().getBindAddress())) {
                    service.rebindServer(chosen);
                    Toast.makeText(MainActivity.this,
                            "0.0.0.0".equals(chosen) ? "Listening on all interfaces" : "Bound to " + chosen,
                            Toast.LENGTH_SHORT).show();
                }
            }
            @Override
            public void onNothingSelected(AdapterView<?> parent) {}
        });
        bindCard.addView(spBindInterface);
        root.addView(bindCard);

        // Card 1: Pairing PIN
        LinearLayout pinCard = makeCard();
        pinCard.addView(makeSectionTitle("PAIRING PIN (ENTER ON MAC / WINDOWS / ANDROID)"));
        LinearLayout pinRow = new LinearLayout(this);
        pinRow.setOrientation(LinearLayout.HORIZONTAL);
        pinRow.setGravity(Gravity.CENTER_VERTICAL);
        tvPin = new TextView(this);
        tvPin.setText("------");
        tvPin.setTextColor(Color.parseColor("#60A5FA"));
        tvPin.setTextSize(28);
        tvPin.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        tvPin.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        Button btnNewPin = makeButton("New PIN", "#1E293B");
        btnNewPin.setOnClickListener(v -> {
            if (service != null) tvPin.setText(service.regeneratePin());
        });
        pinRow.addView(tvPin);
        pinRow.addView(btnNewPin);
        pinCard.addView(pinRow);
        root.addView(pinCard);

        // Card 2: Drop Folder
        LinearLayout folderCard = makeCard();
        folderCard.addView(makeSectionTitle("DROP FOLDER (ALL RECEIVED FILES SAVE HERE)"));
        tvDropFolder = new TextView(this);
        tvDropFolder.setTextColor(Color.parseColor("#E2E8F0"));
        tvDropFolder.setTextSize(13);
        tvDropFolder.setPadding(0, dp(4), 0, dp(8));
        folderCard.addView(tvDropFolder);

        Button btnPickFolder = makeButton("Choose Drop Folder", "#2563EB");
        btnPickFolder.setOnClickListener(v -> {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
            startActivityForResult(intent, REQ_PICK_FOLDER);
        });
        folderCard.addView(btnPickFolder);

        swAutoAccept = new Switch(this);
        swAutoAccept.setText("Auto-save incoming files");
        swAutoAccept.setTextColor(Color.parseColor("#CBD5E1"));
        swAutoAccept.setPadding(0, dp(10), 0, 0);
        swAutoAccept.setOnCheckedChangeListener((btn, checked) -> {
            if (service != null) service.getConfig().setAutoAccept(checked);
        });
        folderCard.addView(swAutoAccept);
        root.addView(folderCard);

        // Card 2b: Pool Folder Mesh Sync
        LinearLayout poolCard = makeCard();
        poolCard.addView(makeSectionTitle("POOL FOLDER MESH SYNC"));
        swPoolSync = new Switch(this);
        swPoolSync.setText("Enable Pool Sync across devices");
        swPoolSync.setTextColor(Color.parseColor("#CBD5E1"));
        swPoolSync.setOnCheckedChangeListener((btn, checked) -> {
            if (service != null) {
                service.getConfig().setPoolSyncEnabled(checked);
                if (checked && service.getPoolSync() != null) {
                    bg.execute(() -> service.getPoolSync().syncNow());
                } else if (service.getPoolSync() != null) {
                    service.getPoolSync().emitStatus();
                }
            }
        });
        poolCard.addView(swPoolSync);

        tvPoolFolder = new TextView(this);
        tvPoolFolder.setTextColor(Color.parseColor("#E2E8F0"));
        tvPoolFolder.setTextSize(12);
        tvPoolFolder.setPadding(0, dp(6), 0, dp(6));
        poolCard.addView(tvPoolFolder);

        LinearLayout poolBtnRow = new LinearLayout(this);
        poolBtnRow.setOrientation(LinearLayout.HORIZONTAL);
        Button btnPickPool = makeButton("Choose Pool Folder", "#2563EB");
        btnPickPool.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        btnPickPool.setOnClickListener(v -> {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
            startActivityForResult(intent, REQ_PICK_POOL_FOLDER);
        });
        Button btnSyncNow = makeButton("↻ Sync", "#1E293B");
        btnSyncNow.setOnClickListener(v -> {
            if (service != null && service.getPoolSync() != null) {
                bg.execute(() -> service.getPoolSync().syncNow());
            }
        });
        poolBtnRow.addView(btnPickPool);
        poolBtnRow.addView(btnSyncNow);
        poolCard.addView(poolBtnRow);

        tvPoolStatus = new TextView(this);
        tvPoolStatus.setText("0 files · Sync OFF");
        tvPoolStatus.setTextColor(Color.parseColor("#94A3B8"));
        tvPoolStatus.setTextSize(12);
        tvPoolStatus.setPadding(0, dp(6), 0, dp(6));
        poolCard.addView(tvPoolStatus);

        poolFilesContainer = new LinearLayout(this);
        poolFilesContainer.setOrientation(LinearLayout.VERTICAL);
        poolCard.addView(poolFilesContainer);
        root.addView(poolCard);

        // Card 3: Add Tailscale / LAN Peer
        LinearLayout addCard = makeCard();
        addCard.addView(makeSectionTitle("ADD PEER (TAILSCALE 100.X.Y.Z OR LAN IP)"));
        LinearLayout addRow = new LinearLayout(this);
        addRow.setOrientation(LinearLayout.HORIZONTAL);
        etPeerHost = new EditText(this);
        etPeerHost.setHint("e.g. 100.64.0.5 or 192.168.1.20");
        etPeerHost.setTextColor(Color.WHITE);
        etPeerHost.setHintTextColor(Color.parseColor("#64748B"));
        etPeerHost.setSingleLine(true);
        etPeerHost.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        Button btnAdd = makeButton("Add", "#2563EB");
        btnAdd.setOnClickListener(v -> addManualPeer());
        addRow.addView(etPeerHost);
        addRow.addView(btnAdd);
        addCard.addView(addRow);
        root.addView(addCard);

        // Card 4: Available Devices
        LinearLayout peersCard = makeCard();
        LinearLayout peersHeader = new LinearLayout(this);
        peersHeader.setOrientation(LinearLayout.HORIZONTAL);
        peersHeader.setGravity(Gravity.CENTER_VERTICAL);
        TextView peersTitle = makeSectionTitle("AVAILABLE DEVICES (TAP TO MULTI-SELECT)");
        peersTitle.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        Button btnSelectAll = makeButton("Select All", "#1E293B");
        btnSelectAll.setOnClickListener(v -> {
            List<DiscoveryManager.Peer> paired = new ArrayList<>();
            for (DiscoveryManager.Peer p : currentPeers) if (p.trusted) paired.add(p);
            boolean allSel = !paired.isEmpty();
            for (DiscoveryManager.Peer p : paired) {
                if (!selectedPeerIds.contains(p.deviceId)) { allSel = false; break; }
            }
            if (allSel) {
                selectedPeerIds.clear();
            } else {
                for (DiscoveryManager.Peer p : paired) selectedPeerIds.add(p.deviceId);
            }
            onPeersUpdated(currentPeers);
        });
        peersHeader.addView(peersTitle);
        peersHeader.addView(btnSelectAll);
        peersCard.addView(peersHeader);
        peersContainer = new LinearLayout(this);
        peersContainer.setOrientation(LinearLayout.VERTICAL);
        peersCard.addView(peersContainer);
        root.addView(peersCard);

        // Card 5: Drag & Drop + Send Files
        LinearLayout dropCard = makeCard();
        dropCard.addView(makeSectionTitle("SEND FILES (DRAG & DROP OR PICK)"));
        tvSelectedPeer = new TextView(this);
        tvSelectedPeer.setText("Select a paired device above, then drop or pick files");
        tvSelectedPeer.setTextColor(Color.parseColor("#94A3B8"));
        tvSelectedPeer.setTextSize(13);
        tvSelectedPeer.setPadding(0, dp(4), 0, dp(10));
        dropCard.addView(tvSelectedPeer);

        Button btnPickFiles = makeButton("Pick Files to Send", "#10B981");
        btnPickFiles.setOnClickListener(v -> {
            List<DiscoveryManager.Peer> targets = getSelectedPairedPeers();
            if (targets.isEmpty()) {
                Toast.makeText(this, "Select at least one paired device above first", Toast.LENGTH_SHORT).show();
                return;
            }
            if (!pendingSharedUris.isEmpty()) {
                List<Uri> toSend = new ArrayList<>(pendingSharedUris);
                pendingSharedUris.clear();
                sendUrisToPeers(targets, toSend);
                return;
            }
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("*/*");
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            startActivityForResult(intent, REQ_PICK_FILES);
        });
        dropCard.addView(btnPickFiles);

        // Native Android Drag & Drop target (split-screen / tablet drag & drop)
        dropCard.setOnDragListener((v, event) -> {
            switch (event.getAction()) {
                case DragEvent.ACTION_DRAG_STARTED:
                    return true;
                case DragEvent.ACTION_DRAG_ENTERED:
                    v.setAlpha(0.8f);
                    return true;
                case DragEvent.ACTION_DRAG_EXITED:
                case DragEvent.ACTION_DRAG_ENDED:
                    v.setAlpha(1.0f);
                    return true;
                case DragEvent.ACTION_DROP:
                    v.setAlpha(1.0f);
                    List<DiscoveryManager.Peer> targets = getSelectedPairedPeers();
                    if (targets.isEmpty()) {
                        Toast.makeText(this, "Select at least one paired device first", Toast.LENGTH_SHORT).show();
                        return true;
                    }
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                        requestDragAndDropPermissions(event);
                    }
                    ClipData clip = event.getClipData();
                    if (clip != null && clip.getItemCount() > 0) {
                        List<Uri> dropped = new ArrayList<>();
                        for (int i = 0; i < clip.getItemCount(); i++) {
                            Uri u = clip.getItemAt(i).getUri();
                            if (u != null) dropped.add(u);
                        }
                        if (!dropped.isEmpty()) sendUrisToPeers(targets, dropped);
                    }
                    return true;
                default:
                    return false;
            }
        });
        root.addView(dropCard);

        // Card 6: Progress & Activity Log
        LinearLayout progCard = makeCard();
        progCard.addView(makeSectionTitle("TRANSFER PROGRESS"));
        tvProgressLabel = new TextView(this);
        tvProgressLabel.setText("Idle — Ready to send & receive");
        tvProgressLabel.setTextColor(Color.parseColor("#CBD5E1"));
        tvProgressLabel.setTextSize(13);
        progCard.addView(tvProgressLabel);

        progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        progressBar.setProgress(0);
        progCard.addView(progressBar);

        tvLog = new TextView(this);
        tvLog.setTextColor(Color.parseColor("#94A3B8"));
        tvLog.setTextSize(12);
        tvLog.setPadding(0, dp(8), 0, 0);
        progCard.addView(tvLog);
        root.addView(progCard);

        scroll.addView(root);
        return scroll;
    }

    private void refreshUiFromService() {
        if (service == null) return;
        runOnUiThread(() -> {
            ConfigStore cfg = service.getConfig();
            etDeviceName.setText(cfg.getDeviceName());
            tvPin.setText(service.getPin());
            tvDropFolder.setText(cfg.getDropFolderLabel());
            swAutoAccept.setChecked(cfg.isAutoAccept());
            tvPoolFolder.setText(cfg.getPoolFolderLabel());
            swPoolSync.setChecked(cfg.isPoolSyncEnabled());

            List<DiscoveryManager.LocalAddress> addrs = DiscoveryManager.getLocalAddresses();
            StringBuilder sb = new StringBuilder();
            List<String> labels = new ArrayList<>();
            bindValues.clear();
            labels.add("All Interfaces (LAN + Tailscale)");
            bindValues.add("0.0.0.0");

            for (DiscoveryManager.LocalAddress a : addrs) {
                if (sb.length() > 0) sb.append("  |  ");
                String tag = a.isTailscale ? "Tailscale: " : "LAN: ";
                sb.append(tag).append(a.ip).append(":").append(cfg.getPort());
                labels.add(tag + a.ip);
                bindValues.add(a.ip);
            }
            if (sb.length() == 0) sb.append("Port ").append(cfg.getPort());
            tvAddresses.setText(sb.toString());

            updatingSpinner = true;
            ArrayAdapter<String> adapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, labels);
            adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
            spBindInterface.setAdapter(adapter);
            int idx = bindValues.indexOf(cfg.getBindAddress());
            spBindInterface.setSelection(idx >= 0 ? idx : 0);
            updatingSpinner = false;
        });
    }

    private void addManualPeer() {
        String host = etPeerHost.getText().toString().trim();
        if (host.isEmpty()) return;
        if (service == null || service.getDiscovery() == null) {
            Toast.makeText(this, "Service is still starting — try again in a second", Toast.LENGTH_SHORT).show();
            return;
        }
        bg.execute(() -> {
            try {
                DiscoveryManager.Peer p = service.getDiscovery().probeAndAdd(host, ConfigStore.DEFAULT_PORT, true);
                runOnUiThread(() -> {
                    etPeerHost.setText("");
                    if (p.trusted) selectedPeerIds.add(p.deviceId);
                    updateSelectedSummary();
                    Toast.makeText(this, "Found " + p.name, Toast.LENGTH_SHORT).show();
                });
            } catch (Exception e) {
                runOnUiThread(() -> Toast.makeText(this, "Could not reach " + host + ": " + e.getMessage(), Toast.LENGTH_LONG).show());
            }
        });
    }

    private void showPairDialog(DiscoveryManager.Peer peer) {
        EditText input = new EditText(this);
        input.setHint("6-digit PIN");
        input.setInputType(InputType.TYPE_CLASS_NUMBER);
        new AlertDialog.Builder(this)
                .setTitle("Pair with " + peer.name)
                .setMessage("Enter the 6-digit PIN shown on " + peer.name + "\nTLS Fingerprint:\n" + peer.fingerprint)
                .setView(input)
                .setPositiveButton("Pair", (d, w) -> {
                    String pin = input.getText().toString().trim();
                    bg.execute(() -> {
                        try {
                            TransferClient.pairWithPeer(service.getConfig(), service.getFingerprint(), peer, pin);
                            if (service.getDiscovery() != null) {
                                service.getDiscovery().setPreferredHost(peer.deviceId, peer.host);
                                service.getDiscovery().refreshTrustFlags();
                            }
                            runOnUiThread(() -> {
                                selectedPeerIds.add(peer.deviceId);
                                updateSelectedSummary();
                                Toast.makeText(this, "Paired with " + peer.name + "!", Toast.LENGTH_SHORT).show();
                            });
                        } catch (Exception e) {
                            runOnUiThread(() -> Toast.makeText(this, "Pair failed: " + e.getMessage(), Toast.LENGTH_LONG).show());
                        }
                    });
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void sendUrisToPeers(List<DiscoveryManager.Peer> peers, List<Uri> uris) {
        if (peers.isEmpty()) return;
        Toast.makeText(this, "Sending " + uris.size() + " file(s) to " + peers.size() + " device(s)...", Toast.LENGTH_SHORT).show();
        for (DiscoveryManager.Peer peer : peers) {
            sendUrisToPeer(peer, uris);
        }
    }

    private void sendUrisToPeer(DiscoveryManager.Peer peer, List<Uri> uris) {
        bg.execute(() -> {
            try {
                TransferClient.sendUris(this, service.getConfig(), peer, uris, new TransferClient.ProgressCallback() {
                    @Override
                    public void onProgress(String fileName, long sent, long total, boolean done) {
                        int pct = total > 0 ? (int) Math.min(100, (sent * 100) / total) : (done ? 100 : 0);
                        runOnUiThread(() -> {
                            tvProgressLabel.setText("↑ " + fileName + " → " + peer.name + " (" + pct + "%)");
                            progressBar.setProgress(pct);
                        });
                    }

                    @Override
                    public void onStatus(String message) {
                        onLog(message);
                    }
                });
            } catch (Exception e) {
                runOnUiThread(() -> Toast.makeText(this, "Send error (" + peer.name + "): " + e.getMessage(), Toast.LENGTH_LONG).show());
            }
        });
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (resultCode != RESULT_OK || data == null) return;

        if (requestCode == REQ_PICK_FOLDER) {
            Uri treeUri = data.getData();
            if (treeUri != null && service != null) {
                int flags = data.getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                getContentResolver().takePersistableUriPermission(treeUri, flags);
                String label = treeUri.getLastPathSegment();
                service.getConfig().setDropTreeUri(treeUri.toString(), label != null ? label : treeUri.toString());
                tvDropFolder.setText(service.getConfig().getDropFolderLabel());
                Toast.makeText(this, "Drop folder updated!", Toast.LENGTH_SHORT).show();
            }
        } else if (requestCode == REQ_PICK_POOL_FOLDER) {
            Uri treeUri = data.getData();
            if (treeUri != null && service != null) {
                int flags = data.getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                getContentResolver().takePersistableUriPermission(treeUri, flags);
                String label = treeUri.getLastPathSegment();
                service.getConfig().setPoolTreeUri(treeUri.toString(), label != null ? label : treeUri.toString());
                tvPoolFolder.setText(service.getConfig().getPoolFolderLabel());
                if (service.getConfig().isPoolSyncEnabled() && service.getPoolSync() != null) {
                    bg.execute(() -> service.getPoolSync().syncNow());
                }
                Toast.makeText(this, "Pool folder updated!", Toast.LENGTH_SHORT).show();
            }
        } else if (requestCode == REQ_PICK_FILES) {
            List<Uri> uris = new ArrayList<>();
            if (data.getClipData() != null) {
                ClipData cd = data.getClipData();
                for (int i = 0; i < cd.getItemCount(); i++) uris.add(cd.getItemAt(i).getUri());
            } else if (data.getData() != null) {
                uris.add(data.getData());
            }
            List<DiscoveryManager.Peer> targets = getSelectedPairedPeers();
            if (!uris.isEmpty() && !targets.isEmpty()) {
                sendUrisToPeers(targets, uris);
            }
        }
    }

    @Override
    public void onPeersUpdated(List<DiscoveryManager.Peer> peers) {
        currentPeers = peers;
        runOnUiThread(() -> {
            peersContainer.removeAllViews();
            if (peers.isEmpty()) {
                TextView empty = new TextView(this);
                empty.setText("Scanning LAN... For Tailscale, add peer's 100.x.y.z IP above.");
                empty.setTextColor(Color.parseColor("#64748B"));
                empty.setPadding(0, dp(6), 0, dp(6));
                peersContainer.addView(empty);
                return;
            }
            for (DiscoveryManager.Peer p : peers) {
                boolean isSel = p.trusted && selectedPeerIds.contains(p.deviceId);
                String prefix = !p.trusted ? "" : (isSel ? "☑ " : "☐ ");
                Button row = makeButton(
                        prefix + p.name + " (" + p.platform + " · " + p.host + ")  " +
                                (p.trusted ? "[✓ Paired]" : "[Pair PIN]"),
                        isSel ? "#1D4ED8" : "#0F172A"
                );
                row.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
                row.setOnClickListener(v -> {
                    if (!p.trusted) {
                        showPairDialog(p);
                        return;
                    }
                    if (selectedPeerIds.contains(p.deviceId)) {
                        selectedPeerIds.remove(p.deviceId);
                    } else {
                        selectedPeerIds.add(p.deviceId);
                    }
                    updateSelectedSummary();
                    onPeersUpdated(currentPeers);
                });
                LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                lp.topMargin = dp(6);
                peersContainer.addView(row, lp);
            }
            updateSelectedSummary();
        });
    }

    @Override
    public void onPinUpdated(String pin) {
        runOnUiThread(() -> tvPin.setText(pin));
    }

    @Override
    public void onIncomingTransfer(String transferId, String fromName, int fileCount, long totalBytes) {
        runOnUiThread(() -> new AlertDialog.Builder(this)
                .setTitle("Incoming Files from " + fromName)
                .setMessage(fileCount + " file(s) (" + (totalBytes / 1024) + " KB). Save to Drop Folder?")
                .setPositiveButton("Accept", (d, w) -> {
                    if (service != null) service.respondToTransfer(transferId, true);
                })
                .setNegativeButton("Decline", (d, w) -> {
                    if (service != null) service.respondToTransfer(transferId, false);
                })
                .setCancelable(false)
                .show());
    }

    @Override
    public void onReceiveProgress(String fileName, String fromName, long received, long total, boolean done) {
        int pct = total > 0 ? (int) Math.min(100, (received * 100) / total) : (done ? 100 : 0);
        runOnUiThread(() -> {
            tvProgressLabel.setText("↓ " + fileName + " from " + fromName + " (" + pct + "%)");
            progressBar.setProgress(pct);
        });
    }

    @Override
    public void onPoolUpdated(List<PoolSyncManager.PoolEntry> activeFiles, long totalBytes, String statusText) {
        runOnUiThread(() -> {
            String sizeLabel = totalBytes >= 1024 * 1024
                    ? String.format(java.util.Locale.US, "%.1f MB", totalBytes / (1024.0 * 1024.0))
                    : (totalBytes / 1024) + " KB";
            tvPoolStatus.setText(activeFiles.size() + " file(s) (" + sizeLabel + ") · " + statusText);

            poolFilesContainer.removeAllViews();
            for (PoolSyncManager.PoolEntry f : activeFiles) {
                LinearLayout row = new LinearLayout(this);
                row.setOrientation(LinearLayout.HORIZONTAL);
                row.setGravity(Gravity.CENTER_VERTICAL);
                row.setPadding(dp(8), dp(6), dp(8), dp(6));
                GradientDrawable rowBg = new GradientDrawable();
                rowBg.setColor(Color.parseColor("#0B0F17"));
                rowBg.setCornerRadius(dp(8));
                row.setBackground(rowBg);

                TextView tvName = new TextView(this);
                tvName.setText(f.relPath);
                tvName.setTextColor(Color.parseColor("#E2E8F0"));
                tvName.setTextSize(12);
                tvName.setSingleLine(true);
                tvName.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));

                Button btnShow = makeButton("Show", "#1E293B");
                btnShow.setTextSize(11);
                btnShow.setPadding(dp(10), dp(6), dp(10), dp(6));
                btnShow.setOnClickListener(v -> {
                    if (service == null || service.getPoolSync() == null) return;
                    Uri uri = service.getPoolSync().getViewUriForFile(f.relPath);
                    if (uri == null) {
                        Toast.makeText(this, "File not found locally", Toast.LENGTH_SHORT).show();
                        return;
                    }
                    try {
                        Intent viewIntent = new Intent(Intent.ACTION_VIEW);
                        viewIntent.setDataAndType(uri, "*/*");
                        viewIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        startActivity(Intent.createChooser(viewIntent, "Open " + f.relPath));
                    } catch (Exception e) {
                        Toast.makeText(this, "Saved at: " + service.getConfig().getPoolFolderLabel() + "/" + f.relPath, Toast.LENGTH_LONG).show();
                    }
                });

                Button btnDel = makeButton("Delete", "#7F1D1D");
                btnDel.setTextSize(11);
                btnDel.setPadding(dp(10), dp(6), dp(10), dp(6));
                LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                dlp.leftMargin = dp(6);
                btnDel.setLayoutParams(dlp);
                btnDel.setOnClickListener(v -> new AlertDialog.Builder(this)
                        .setTitle("Delete Permanently?")
                        .setMessage("Permanently delete \"" + f.relPath + "\" from this device and all synced devices?")
                        .setPositiveButton("Delete", (d, w) -> {
                            if (service != null && service.getPoolSync() != null) {
                                bg.execute(() -> service.getPoolSync().permanentDeleteFile(f.relPath));
                            }
                        })
                        .setNegativeButton("Cancel", null)
                        .show());

                row.addView(tvName);
                row.addView(btnShow);
                row.addView(btnDel);

                LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                rlp.topMargin = dp(6);
                poolFilesContainer.addView(row, rlp);
            }
        });
    }

    @Override
    public void onLog(String msg) {
        runOnUiThread(() -> tvLog.setText(msg));
    }

    private LinearLayout makeCard() {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        int p = dp(14);
        card.setPadding(p, p, p, p);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.parseColor("#131926"));
        bg.setCornerRadius(dp(12));
        bg.setStroke(dp(1), Color.parseColor("#26324A"));
        card.setBackground(bg);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(12);
        card.setLayoutParams(lp);
        return card;
    }

    private TextView makeSectionTitle(String text) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextColor(Color.parseColor("#94A3B8"));
        tv.setTextSize(11);
        tv.setTypeface(null, Typeface.BOLD);
        tv.setPadding(0, 0, 0, dp(6));
        return tv;
    }

    private Button makeButton(String text, String hexColor) {
        Button b = new Button(this);
        b.setText(text);
        b.setTextColor(Color.WHITE);
        b.setAllCaps(false);
        GradientDrawable gd = new GradientDrawable();
        gd.setColor(Color.parseColor(hexColor));
        gd.setCornerRadius(dp(8));
        b.setBackground(gd);
        b.setPadding(dp(14), dp(10), dp(14), dp(10));
        return b;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
