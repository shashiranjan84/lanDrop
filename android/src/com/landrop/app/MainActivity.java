package com.landrop.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.KeyguardManager;
import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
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
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PersistableBundle;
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
    private static final int REQ_AUTH_SECRET = 1004;
    private static final int REQ_JOIN_POOL_FOLDER = 1005;

    private LanDropService service;
    private boolean bound = false;
    private final ExecutorService bg = Executors.newCachedThreadPool();

    private TextView tvAddresses;
    private EditText etDeviceName;
    private EditText etDeviceTags;
    private Spinner spBindInterface;
    private final List<String> bindValues = new ArrayList<>();
    private boolean updatingSpinner = false;
    private boolean updatingPoolSpinner = false;
    private TextView tvPin;
    private TextView tvDropFolder;
    private Switch swAutoAccept;
    private Spinner spActivePool;
    private final List<String> poolIds = new ArrayList<>();
    private TextView tvPoolScope;
    private TextView tvPoolFolder;
    private TextView tvPoolStatus;
    private LinearLayout discoveredPoolsContainer;
    private LinearLayout poolFilesContainer;
    private Switch swPoolSync;
    private PoolSyncManager.DiscoveredPool pendingJoinPool = null;
    private LinearLayout tagGroupsContainer;
    private LinearLayout secretsContainer;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private String pendingAuthSecretId = null;
    private String pendingAuthAction = null; // "reveal" | "copy"
    private String lastCopiedSecret = null;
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
        etDeviceName.setEnabled(false);
        etDeviceName.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        Button btnSaveName = makeButton("Save", "#1E293B");
        btnSaveName.setVisibility(View.GONE);
        Button btnEditName = makeButton("✎", "#1E293B");
        btnEditName.setOnClickListener(v -> {
            etDeviceName.setEnabled(true);
            etDeviceName.requestFocus();
            etDeviceName.setSelection(etDeviceName.getText().length());
            btnSaveName.setText("Save");
            btnSaveName.setTextColor(Color.WHITE);
            btnSaveName.setEnabled(true);
            btnSaveName.setVisibility(View.VISIBLE);
            btnEditName.setVisibility(View.GONE);
        });
        btnSaveName.setOnClickListener(v -> {
            if (service == null) return;
            String newName = etDeviceName.getText().toString().trim();
            if (newName.isEmpty()) return;
            service.getConfig().setDeviceName(newName);
            if (service.getDiscovery() != null) {
                bg.execute(() -> service.getDiscovery().broadcastPresence());
            }
            etDeviceName.setEnabled(false);
            btnSaveName.setText("✓");
            btnSaveName.setTextColor(Color.parseColor("#10B981"));
            btnSaveName.setEnabled(false);
            btnSaveName.setVisibility(View.VISIBLE);
            btnEditName.setVisibility(View.VISIBLE);
            Toast.makeText(this, "Renamed device to \"" + newName + "\"", Toast.LENGTH_SHORT).show();
        });
        nameRow.addView(etDeviceName);
        nameRow.addView(btnSaveName);
        nameRow.addView(btnEditName);
        bindCard.addView(nameRow);

        TextView tagsTitle = makeSectionTitle("DEVICE TAGS / GROUPS (COMMA-SEPARATED)");
        tagsTitle.setPadding(0, dp(8), 0, dp(4));
        bindCard.addView(tagsTitle);
        LinearLayout tagsRow = new LinearLayout(this);
        tagsRow.setOrientation(LinearLayout.HORIZONTAL);
        etDeviceTags = new EditText(this);
        etDeviceTags.setHint("e.g. phones, personal, work");
        etDeviceTags.setTextColor(Color.WHITE);
        etDeviceTags.setHintTextColor(Color.parseColor("#64748B"));
        etDeviceTags.setSingleLine(true);
        etDeviceTags.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        Button btnSaveTags = makeButton("Save Tags", "#1E293B");
        btnSaveTags.setOnClickListener(v -> {
            if (service == null) return;
            String raw = etDeviceTags.getText().toString();
            List<String> list = new ArrayList<>();
            for (String part : raw.split(",")) {
                String clean = ConfigStore.normalizeTag(part);
                if (!clean.isEmpty() && !list.contains(clean)) list.add(clean);
            }
            service.getConfig().setDeviceTags(list);
            etDeviceTags.setText(String.join(", ", list));
            if (service.getDiscovery() != null) {
                bg.execute(() -> service.getDiscovery().broadcastPresence());
            }
            Toast.makeText(this, list.isEmpty() ? "Cleared device tags" : "Saved tags: #" + String.join(" #", list), Toast.LENGTH_SHORT).show();
        });
        tagsRow.addView(etDeviceTags);
        tagsRow.addView(btnSaveTags);
        bindCard.addView(tagsRow);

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

        // Card 2b: Multi-Pool Folder Mesh Sync
        LinearLayout poolCard = makeCard();
        LinearLayout poolHeader = new LinearLayout(this);
        poolHeader.setOrientation(LinearLayout.HORIZONTAL);
        poolHeader.setGravity(Gravity.CENTER_VERTICAL);
        TextView poolTitle = makeSectionTitle("MULTI-POOL MESH SYNC (FASTCDC DELTA)");
        poolTitle.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        Button btnNewPool = makeButton("+ New Pool", "#2563EB");
        btnNewPool.setTextSize(11);
        btnNewPool.setOnClickListener(v -> showCreatePoolDialog());
        poolHeader.addView(poolTitle);
        poolHeader.addView(btnNewPool);
        poolCard.addView(poolHeader);

        spActivePool = new Spinner(this);
        spActivePool.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
            @Override
            public void onItemSelected(AdapterView<?> parent, View view, int pos, long id) {
                if (updatingPoolSpinner || service == null || pos < 0 || pos >= poolIds.size()) return;
                String chosenId = poolIds.get(pos);
                if (service.getPoolSync() != null) {
                    service.getPoolSync().setActivePoolId(chosenId);
                }
                refreshActivePoolCard();
            }
            @Override
            public void onNothingSelected(AdapterView<?> parent) {}
        });
        poolCard.addView(spActivePool);

        tvPoolScope = new TextView(this);
        tvPoolScope.setTextColor(Color.parseColor("#93C5FD"));
        tvPoolScope.setTextSize(11);
        tvPoolScope.setPadding(0, dp(2), 0, dp(4));
        poolCard.addView(tvPoolScope);

        swPoolSync = new Switch(this);
        swPoolSync.setText("Enable Sync for this Pool");
        swPoolSync.setTextColor(Color.parseColor("#CBD5E1"));
        swPoolSync.setOnCheckedChangeListener((btn, checked) -> {
            if (updatingPoolSpinner || service == null) return;
            String pid = service.getPoolSync() != null ? service.getPoolSync().getActivePoolId() : "default";
            ConfigStore.PoolConfig pc = service.getConfig().getPool(pid);
            if (pc != null) {
                pc.enabled = checked;
                service.getConfig().upsertPool(pc);
                if (service.getPoolSync() != null) {
                    service.getPoolSync().syncSubPoolsWithConfig();
                    if (checked) bg.execute(() -> service.getPoolSync().syncNow());
                    else service.getPoolSync().emitStatus();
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
        Button btnPickPool = makeButton("Choose Folder", "#2563EB");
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

        discoveredPoolsContainer = new LinearLayout(this);
        discoveredPoolsContainer.setOrientation(LinearLayout.VERTICAL);
        poolCard.addView(discoveredPoolsContainer);

        poolFilesContainer = new LinearLayout(this);
        poolFilesContainer.setOrientation(LinearLayout.VERTICAL);
        poolCard.addView(poolFilesContainer);
        root.addView(poolCard);

        // Card 2c: Encrypted Secrets (RAM-Only + Device Auth)
        LinearLayout secretsCard = makeCard();
        LinearLayout secHeader = new LinearLayout(this);
        secHeader.setOrientation(LinearLayout.HORIZONTAL);
        secHeader.setGravity(Gravity.CENTER_VERTICAL);
        TextView secTitle = makeSectionTitle("ENCRYPTED SECRETS (RAM-ONLY · PIN/BIOMETRIC)");
        secTitle.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        Button btnSendSecret = makeButton("+ Send Secret", "#2563EB");
        btnSendSecret.setTextSize(12);
        btnSendSecret.setOnClickListener(v -> showSendSecretDialog());
        secHeader.addView(secTitle);
        secHeader.addView(btnSendSecret);
        secretsCard.addView(secHeader);

        secretsContainer = new LinearLayout(this);
        secretsContainer.setOrientation(LinearLayout.VERTICAL);
        TextView emptySec = new TextView(this);
        emptySec.setText("No active secrets in RAM. Received passwords auto-expire.");
        emptySec.setTextColor(Color.parseColor("#64748B"));
        emptySec.setTextSize(12);
        emptySec.setPadding(0, dp(6), 0, 0);
        secretsContainer.addView(emptySec);
        secretsCard.addView(secretsContainer);
        root.addView(secretsCard);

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
        tagGroupsContainer = new LinearLayout(this);
        tagGroupsContainer.setOrientation(LinearLayout.HORIZONTAL);
        peersCard.addView(tagGroupsContainer);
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
            etDeviceTags.setText(String.join(", ", cfg.getDeviceTags()));
            tvPin.setText(service.getPin());
            tvDropFolder.setText(cfg.getDropFolderLabel());
            swAutoAccept.setChecked(cfg.isAutoAccept());
            refreshPoolsSpinner();
            refreshActivePoolCard();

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

    private void showSendSecretDialog() {
        List<DiscoveryManager.Peer> targets = getSelectedPairedPeers();
        if (targets.isEmpty()) {
            Toast.makeText(this, "Select at least one paired device first", Toast.LENGTH_SHORT).show();
            return;
        }
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        int p = dp(16);
        box.setPadding(p, dp(8), p, dp(8));

        EditText etLabel = new EditText(this);
        etLabel.setHint("Label (e.g. Wi-Fi Password)");
        EditText etUser = new EditText(this);
        etUser.setHint("Username / Email (optional)");
        EditText etPass = new EditText(this);
        etPass.setHint("Password or secret");
        etPass.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        EditText etNote = new EditText(this);
        etNote.setHint("Note (optional)");

        Button btnGen = makeButton("Generate Strong Password", "#1E293B");
        btnGen.setOnClickListener(v -> {
            etPass.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD);
            etPass.setText(SecretVault.generateStrongPassword(20));
        });

        Spinner spTtl = new Spinner(this);
        String[] ttlLabels = new String[]{"Expires in 1 min", "Expires in 5 min", "Expires in 15 min", "Expires in 1 hour"};
        int[] ttlValues = new int[]{60, 300, 900, 3600};
        ArrayAdapter<String> ttlAdapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, ttlLabels);
        ttlAdapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        spTtl.setAdapter(ttlAdapter);
        spTtl.setSelection(1);

        Switch swBurn = new Switch(this);
        swBurn.setText("Burn after first view/copy");

        box.addView(etLabel);
        box.addView(etUser);
        box.addView(etPass);
        box.addView(btnGen);
        box.addView(etNote);
        box.addView(spTtl);
        box.addView(swBurn);

        new AlertDialog.Builder(this)
                .setTitle("Send Encrypted Secret (" + targets.size() + " device" + (targets.size() > 1 ? "s" : "") + ")")
                .setView(box)
                .setPositiveButton("Send", (d, w) -> {
                    String label = etLabel.getText().toString().trim();
                    String user = etUser.getText().toString().trim();
                    String pass = etPass.getText().toString();
                    String note = etNote.getText().toString().trim();
                    int ttl = ttlValues[Math.max(0, spTtl.getSelectedItemPosition())];
                    boolean burn = swBurn.isChecked();
                    if (pass.isEmpty()) {
                        Toast.makeText(this, "Enter a password to send", Toast.LENGTH_SHORT).show();
                        return;
                    }
                    for (DiscoveryManager.Peer peer : targets) {
                        bg.execute(() -> {
                            try {
                                TransferClient.sendSecret(service.getConfig(), peer,
                                        label.isEmpty() ? "Shared Secret" : label, user, pass, note, ttl, burn);
                                runOnUiThread(() -> Toast.makeText(this, "Sent encrypted secret to " + peer.name, Toast.LENGTH_SHORT).show());
                            } catch (Exception e) {
                                runOnUiThread(() -> Toast.makeText(this, "Secret send error (" + peer.name + "): " + e.getMessage(), Toast.LENGTH_LONG).show());
                            }
                        });
                    }
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void requestDeviceAuthForSecret(String secretId, String action) {
        pendingAuthSecretId = secretId;
        pendingAuthAction = action;
        KeyguardManager km = (KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
        if (km != null && km.isDeviceSecure()) {
            Intent intent = km.createConfirmDeviceCredentialIntent(
                    "lanDrop — Unlock Secret",
                    "copy".equals(action) ? "Verify your device PIN or biometrics to copy this password"
                            : "Verify your device PIN or biometrics to reveal this password");
            if (intent != null) {
                startActivityForResult(intent, REQ_AUTH_SECRET);
                return;
            }
        }
        // Device has no screen lock configured — ask explicit confirmation
        new AlertDialog.Builder(this)
                .setTitle("No Device Lock Set")
                .setMessage("Your device has no PIN/biometric lock configured. Continue to " + action + " this secret?")
                .setPositiveButton("Continue", (d, w) -> performAuthorizedSecretAction())
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void performAuthorizedSecretAction() {
        String id = pendingAuthSecretId;
        String action = pendingAuthAction;
        pendingAuthSecretId = null;
        pendingAuthAction = null;
        if (id == null || service == null || service.getSecretVault() == null) return;
        try {
            if ("copy".equals(action)) {
                SecretVault.UnlockedSecret unlocked = service.getSecretVault().unlock(id, true);
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) {
                    ClipData clip = ClipData.newPlainText("lanDrop secret", unlocked.password);
                    if (Build.VERSION.SDK_INT >= 33) {
                        PersistableBundle extras = new PersistableBundle();
                        extras.putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true);
                        clip.getDescription().setExtras(extras);
                    }
                    cm.setPrimaryClip(clip);
                    lastCopiedSecret = unlocked.password;
                    mainHandler.postDelayed(() -> {
                        try {
                            ClipData cur = cm.getPrimaryClip();
                            if (cur != null && cur.getItemCount() > 0 && lastCopiedSecret != null
                                    && lastCopiedSecret.equals(String.valueOf(cur.getItemAt(0).getText()))) {
                                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                                    cm.clearPrimaryClip();
                                } else {
                                    cm.setPrimaryClip(ClipData.newPlainText("", ""));
                                }
                                Toast.makeText(this, "Clipboard auto-cleared", Toast.LENGTH_SHORT).show();
                            }
                        } catch (Exception ignored) {}
                        lastCopiedSecret = null;
                    }, 30_000);
                }
                Toast.makeText(this, unlocked.burned
                        ? "Copied (auto-clears in 30s) & burned secret!"
                        : "Copied to clipboard — auto-clears in 30s", Toast.LENGTH_LONG).show();
            } else {
                SecretVault.UnlockedSecret unlocked = service.getSecretVault().unlock(id, false);
                StringBuilder msg = new StringBuilder();
                if (unlocked.username != null && !unlocked.username.isEmpty()) {
                    msg.append("Username: ").append(unlocked.username).append("\n\n");
                }
                msg.append("Password:\n").append(unlocked.password);
                if (unlocked.note != null && !unlocked.note.isEmpty()) {
                    msg.append("\n\nNote: ").append(unlocked.note);
                }
                if (unlocked.meta.burnAfterRead) {
                    msg.append("\n\n(One-time secret — burns when closed)");
                }
                AlertDialog dlg = new AlertDialog.Builder(this)
                        .setTitle("🔓 " + unlocked.meta.label)
                        .setMessage(msg.toString())
                        .setPositiveButton("Hide", (d, w) -> {
                            if (unlocked.meta.burnAfterRead && service != null && service.getSecretVault() != null) {
                                service.getSecretVault().burn(id);
                            }
                        })
                        .setOnDismissListener(d -> {
                            if (unlocked.meta.burnAfterRead && service != null && service.getSecretVault() != null) {
                                service.getSecretVault().burn(id);
                            }
                        })
                        .create();
                dlg.show();
                mainHandler.postDelayed(() -> {
                    if (dlg.isShowing()) dlg.dismiss();
                }, 15_000);
            }
        } catch (Exception e) {
            Toast.makeText(this, e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_AUTH_SECRET) {
            if (resultCode == RESULT_OK) {
                performAuthorizedSecretAction();
            } else {
                pendingAuthSecretId = null;
                pendingAuthAction = null;
                Toast.makeText(this, "Authentication cancelled", Toast.LENGTH_SHORT).show();
            }
            return;
        }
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
                String pid = service.getPoolSync() != null ? service.getPoolSync().getActivePoolId() : "default";
                ConfigStore.PoolConfig pc = service.getConfig().getPool(pid);
                if (pc != null) {
                    pc.treeUri = treeUri.toString();
                    pc.folderLabel = label != null ? label : treeUri.toString();
                    service.getConfig().upsertPool(pc);
                    refreshActivePoolCard();
                    if (pc.enabled && service.getPoolSync() != null) {
                        bg.execute(() -> service.getPoolSync().syncNow());
                    }
                }
                Toast.makeText(this, "Pool folder updated!", Toast.LENGTH_SHORT).show();
            }
        } else if (requestCode == REQ_JOIN_POOL_FOLDER) {
            Uri treeUri = data.getData();
            if (treeUri != null && service != null && pendingJoinPool != null) {
                int flags = data.getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                getContentResolver().takePersistableUriPermission(treeUri, flags);
                String label = treeUri.getLastPathSegment();
                ConfigStore.PoolConfig pc = new ConfigStore.PoolConfig();
                pc.id = pendingJoinPool.id;
                pc.name = pendingJoinPool.name;
                pc.treeUri = treeUri.toString();
                pc.folderLabel = label != null ? label : treeUri.toString();
                pc.enabled = true;
                pc.syncMode = (pendingJoinPool.tags != null && !pendingJoinPool.tags.isEmpty()) ? "tags" : "all";
                pc.tags = new ArrayList<>(pendingJoinPool.tags);
                service.getConfig().upsertPool(pc);
                pendingJoinPool = null;
                if (service.getPoolSync() != null) {
                    service.getPoolSync().syncSubPoolsWithConfig();
                    service.getPoolSync().setActivePoolId(pc.id);
                    bg.execute(() -> service.getPoolSync().syncNow());
                }
                refreshPoolsSpinner();
                refreshActivePoolCard();
                Toast.makeText(this, "Joined pool \"" + pc.name + "\"!", Toast.LENGTH_SHORT).show();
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

    private void refreshPoolsSpinner() {
        if (service == null) return;
        updatingPoolSpinner = true;
        List<ConfigStore.PoolConfig> pools = service.getConfig().getPools();
        List<String> labels = new ArrayList<>();
        poolIds.clear();
        for (ConfigStore.PoolConfig pc : pools) {
            poolIds.add(pc.id);
            String scope = ("tags".equals(pc.syncMode) && !pc.tags.isEmpty())
                    ? ("#" + String.join(" #", pc.tags))
                    : "All Paired";
            labels.add(pc.name + " (" + scope + (pc.enabled ? " · ON" : " · OFF") + ")");
        }
        ArrayAdapter<String> ad = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, labels);
        ad.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        spActivePool.setAdapter(ad);
        String activeId = service.getPoolSync() != null ? service.getPoolSync().getActivePoolId() : "default";
        int idx = poolIds.indexOf(activeId);
        spActivePool.setSelection(idx >= 0 ? idx : 0);
        updatingPoolSpinner = false;
    }

    private void refreshActivePoolCard() {
        if (service == null) return;
        updatingPoolSpinner = true;
        String pid = service.getPoolSync() != null ? service.getPoolSync().getActivePoolId() : "default";
        ConfigStore.PoolConfig pc = service.getConfig().getPool(pid);
        if (pc != null) {
            swPoolSync.setChecked(pc.enabled);
            tvPoolFolder.setText(pc.folderLabel);
            String scope = ("tags".equals(pc.syncMode) && !pc.tags.isEmpty())
                    ? ("Tags: #" + String.join(" #", pc.tags))
                    : "Scope: All Paired Devices";
            tvPoolScope.setText("id: " + pc.id + " · " + scope);
        }
        updatingPoolSpinner = false;
    }

    private void showCreatePoolDialog() {
        if (service == null) return;
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(16), dp(8), dp(16), dp(8));
        EditText etName = new EditText(this);
        etName.setHint("Pool name (e.g. Work Docs)");
        EditText etTags = new EditText(this);
        etTags.setHint("Optional tags (e.g. work, phones) — blank = All Paired");
        box.addView(etName);
        box.addView(etTags);

        new AlertDialog.Builder(this)
                .setTitle("Create Sync Pool")
                .setView(box)
                .setPositiveButton("Create", (d, w) -> {
                    String name = etName.getText().toString().trim();
                    if (name.isEmpty()) name = "New Pool";
                    List<String> tags = new ArrayList<>();
                    for (String t : etTags.getText().toString().split(",")) {
                        String clean = ConfigStore.normalizeTag(t);
                        if (!clean.isEmpty() && !tags.contains(clean)) tags.add(clean);
                    }
                    ConfigStore.PoolConfig pc = new ConfigStore.PoolConfig();
                    pc.id = ConfigStore.normalizePoolId(name);
                    if (service.getConfig().getPool(pc.id) != null) {
                        pc.id = pc.id + "-" + (System.currentTimeMillis() % 10000);
                    }
                    pc.name = name;
                    pc.enabled = true;
                    pc.syncMode = tags.isEmpty() ? "all" : "tags";
                    pc.tags = tags;
                    pc.folderLabel = "App Storage / lanDrop-Pools/" + pc.id;
                    service.getConfig().upsertPool(pc);
                    if (service.getPoolSync() != null) {
                        service.getPoolSync().syncSubPoolsWithConfig();
                        service.getPoolSync().setActivePoolId(pc.id);
                        bg.execute(() -> service.getPoolSync().syncNow());
                    }
                    refreshPoolsSpinner();
                    refreshActivePoolCard();
                    Toast.makeText(this, "Created pool \"" + name + "\"", Toast.LENGTH_SHORT).show();
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    @Override
    public void onPeersUpdated(List<DiscoveryManager.Peer> peers) {
        currentPeers = peers;
        runOnUiThread(() -> {
            // Render #tag group quick-select pills
            tagGroupsContainer.removeAllViews();
            java.util.Map<String, List<DiscoveryManager.Peer>> tagMap = new java.util.TreeMap<>();
            for (DiscoveryManager.Peer p : peers) {
                if (!p.trusted) continue;
                for (String t : p.tags) {
                    tagMap.computeIfAbsent(t, k -> new ArrayList<>()).add(p);
                }
            }
            for (java.util.Map.Entry<String, List<DiscoveryManager.Peer>> en : tagMap.entrySet()) {
                Button gp = makeButton("#" + en.getKey() + " (" + en.getValue().size() + ")", "#1E293B");
                gp.setTextSize(11);
                gp.setPadding(dp(10), dp(4), dp(10), dp(4));
                gp.setOnClickListener(v -> {
                    selectedPeerIds.clear();
                    for (DiscoveryManager.Peer m : en.getValue()) selectedPeerIds.add(m.deviceId);
                    updateSelectedSummary();
                    onPeersUpdated(currentPeers);
                    Toast.makeText(this, "Selected #" + en.getKey() + " group", Toast.LENGTH_SHORT).show();
                });
                LinearLayout.LayoutParams glp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                glp.rightMargin = dp(6);
                glp.topMargin = dp(4);
                tagGroupsContainer.addView(gp, glp);
            }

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
                String tagTxt = p.tags.isEmpty() ? "" : ("  #" + String.join(" #", p.tags));
                Button row = makeButton(
                        prefix + p.name + " (" + p.platform + " · " + p.host + ")" + tagTxt + "  " +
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
                row.setOnLongClickListener(v -> {
                    if (!p.trusted || service == null) return false;
                    EditText input = new EditText(this);
                    input.setHint("Local tags (e.g. work, studio)");
                    input.setText(String.join(", ", service.getConfig().getPeerLocalTags(p.deviceId)));
                    new AlertDialog.Builder(this)
                            .setTitle("Local Tags for " + p.name)
                            .setView(input)
                            .setPositiveButton("Save", (d, w) -> {
                                List<String> tags = new ArrayList<>();
                                for (String t : input.getText().toString().split(",")) {
                                    String clean = ConfigStore.normalizeTag(t);
                                    if (!clean.isEmpty() && !tags.contains(clean)) tags.add(clean);
                                }
                                service.getConfig().setPeerLocalTags(p.deviceId, tags);
                                if (service.getDiscovery() != null) service.getDiscovery().refreshTrustFlags();
                            })
                            .setNegativeButton("Cancel", null)
                            .show();
                    return true;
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

            // Render auto-discovered peer pools ready for 1-tap Join
            discoveredPoolsContainer.removeAllViews();
            if (service != null && service.getPoolSync() != null) {
                List<PoolSyncManager.DiscoveredPool> disc = service.getPoolSync().getDiscoveredPools();
                for (PoolSyncManager.DiscoveredPool dpItem : disc) {
                    LinearLayout dRow = new LinearLayout(this);
                    dRow.setOrientation(LinearLayout.HORIZONTAL);
                    dRow.setGravity(Gravity.CENTER_VERTICAL);
                    dRow.setPadding(dp(8), dp(6), dp(8), dp(6));
                    GradientDrawable dbg = new GradientDrawable();
                    dbg.setColor(Color.parseColor("#172554"));
                    dbg.setCornerRadius(dp(8));
                    dRow.setBackground(dbg);
                    TextView dTv = new TextView(this);
                    String tStr = dpItem.tags.isEmpty() ? "" : (" #" + String.join(" #", dpItem.tags));
                    dTv.setText("Peer Pool: " + dpItem.name + " (" + dpItem.fromName + ")" + tStr);
                    dTv.setTextColor(Color.parseColor("#DBEAFE"));
                    dTv.setTextSize(12);
                    dTv.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
                    Button btnJoin = makeButton("Join", "#2563EB");
                    btnJoin.setTextSize(11);
                    btnJoin.setOnClickListener(v -> {
                        pendingJoinPool = dpItem;
                        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
                        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
                        startActivityForResult(intent, REQ_JOIN_POOL_FOLDER);
                    });
                    dRow.addView(dTv);
                    dRow.addView(btnJoin);
                    LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                    dlp.bottomMargin = dp(6);
                    discoveredPoolsContainer.addView(dRow, dlp);
                }
            }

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
    public void onSecretsUpdated(List<SecretVault.SecretMeta> secrets) {
        runOnUiThread(() -> {
            secretsContainer.removeAllViews();
            if (secrets == null || secrets.isEmpty()) {
                TextView empty = new TextView(this);
                empty.setText("No active secrets in RAM. Received passwords auto-expire.");
                empty.setTextColor(Color.parseColor("#64748B"));
                empty.setTextSize(12);
                empty.setPadding(0, dp(6), 0, 0);
                secretsContainer.addView(empty);
                return;
            }
            long now = System.currentTimeMillis();
            for (SecretVault.SecretMeta s : secrets) {
                long remSec = Math.max(0, (s.expiresAt - now) / 1000);
                LinearLayout row = new LinearLayout(this);
                row.setOrientation(LinearLayout.VERTICAL);
                row.setPadding(dp(10), dp(8), dp(10), dp(8));
                GradientDrawable rbg = new GradientDrawable();
                rbg.setColor(Color.parseColor("#0B0F17"));
                rbg.setCornerRadius(dp(8));
                row.setBackground(rbg);

                TextView tvHead = new TextView(this);
                tvHead.setText("🔒 " + s.label + "  ·  from " + s.fromName + "  (" + (remSec / 60) + "m " + (remSec % 60) + "s" + (s.burnAfterRead ? " · 🔥1-time" : "") + ")");
                tvHead.setTextColor(Color.parseColor("#E2E8F0"));
                tvHead.setTextSize(12);
                tvHead.setTypeface(null, Typeface.BOLD);
                row.addView(tvHead);

                LinearLayout btnRow = new LinearLayout(this);
                btnRow.setOrientation(LinearLayout.HORIZONTAL);
                btnRow.setPadding(0, dp(6), 0, 0);

                Button btnReveal = makeButton("👁 Reveal", "#1E293B");
                btnReveal.setTextSize(11);
                btnReveal.setPadding(dp(10), dp(6), dp(10), dp(6));
                btnReveal.setOnClickListener(v -> requestDeviceAuthForSecret(s.secretId, "reveal"));

                Button btnCopy = makeButton("Copy", "#2563EB");
                btnCopy.setTextSize(11);
                btnCopy.setPadding(dp(10), dp(6), dp(10), dp(6));
                LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                clp.leftMargin = dp(6);
                btnCopy.setLayoutParams(clp);
                btnCopy.setOnClickListener(v -> requestDeviceAuthForSecret(s.secretId, "copy"));

                Button btnBurn = makeButton("Burn", "#7F1D1D");
                btnBurn.setTextSize(11);
                btnBurn.setPadding(dp(10), dp(6), dp(10), dp(6));
                LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                blp.leftMargin = dp(6);
                btnBurn.setLayoutParams(blp);
                btnBurn.setOnClickListener(v -> {
                    if (service != null && service.getSecretVault() != null) {
                        service.getSecretVault().burn(s.secretId);
                    }
                });

                btnRow.addView(btnReveal);
                btnRow.addView(btnCopy);
                btnRow.addView(btnBurn);
                row.addView(btnRow);

                LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                lp.topMargin = dp(6);
                secretsContainer.addView(row, lp);
            }
        });
    }

    @Override
    public void onSecretReceived(SecretVault.SecretMeta meta) {
        runOnUiThread(() -> Toast.makeText(this, "🔒 Received encrypted secret \"" + meta.label + "\" from " + meta.fromName, Toast.LENGTH_LONG).show());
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
