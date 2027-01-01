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
import android.text.TextUtils;
import android.view.DragEvent;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.AdapterView;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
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
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends Activity implements LanDropService.UiListener {
    private static final int REQ_PICK_FOLDER = 1001;
    private static final int REQ_PICK_FILES = 1002;
    private static final int REQ_PICK_POOL_FOLDER = 1003;
    private static final int REQ_AUTH_SECRET = 1004;
    private static final int REQ_JOIN_POOL_FOLDER = 1005;

    private static final int TAB_DROP = 0;
    private static final int TAB_POOLS = 1;
    private static final int TAB_SECRETS = 2;
    private static final int TAB_SETTINGS = 3;

    private LanDropService service;
    private boolean bound = false;
    private final ExecutorService bg = Executors.newCachedThreadPool();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    // Shell & Navigation
    private int activeTab = TAB_DROP;
    private final View[] tabPages = new View[4];
    private final LinearLayout[] navItems = new LinearLayout[4];
    private final TextView[] navIcons = new TextView[4];
    private final TextView[] navLabels = new TextView[4];
    private TextView tvHeaderSub;
    private Button btnHeaderPin;

    // Tab 1: Drop
    private LinearLayout addPeerCard;
    private EditText etPeerHost;
    private LinearLayout tagGroupsContainer;
    private LinearLayout peersContainer;
    private TextView tvSelectedPeer;
    private TextView tvProgressLabel;
    private ProgressBar progressBar;
    private TextView tvLog;
    private Button btnSelectAll;

    // Tab 2: Pools
    private LinearLayout poolPillsContainer;
    private TextView tvPoolName;
    private TextView tvPoolScope;
    private TextView tvPoolFolder;
    private TextView tvPoolStatus;
    private Switch swPoolSync;
    private Button btnRemovePool;
    private LinearLayout discoveredPoolsContainer;
    private LinearLayout poolFilesContainer;
    private boolean updatingPoolUi = false;
    private PoolSyncManager.DiscoveredPool pendingJoinPool = null;

    // Tab 3: Secrets
    private LinearLayout secretsContainer;
    private List<SecretVault.SecretMeta> currentSecrets = new ArrayList<>();
    private String pendingAuthSecretId = null;
    private String pendingAuthAction = null;
    private String lastCopiedSecret = null;

    // Tab 4: Settings
    private EditText etDeviceName;
    private Button btnSaveName;
    private Button btnEditName;
    private EditText etDeviceTags;
    private Spinner spBindInterface;
    private final List<String> bindValues = new ArrayList<>();
    private boolean updatingSpinner = false;
    private TextView tvSettingsAddresses;
    private TextView tvFingerprint;
    private TextView tvDropFolder;
    private Switch swAutoAccept;
    private LinearLayout trustedDevicesContainer;

    // Live State
    private String currentPin = "------";
    private List<DiscoveryManager.Peer> currentPeers = new ArrayList<>();
    private final Set<String> selectedPeerIds = new LinkedHashSet<>();
    private List<Uri> pendingSharedUris = new ArrayList<>();

    private final Runnable secretCountdownTicker = new Runnable() {
        @Override
        public void run() {
            if (activeTab == TAB_SECRETS && !currentSecrets.isEmpty()) {
                renderSecretsList(currentSecrets);
            }
            mainHandler.postDelayed(this, 1000);
        }
    };

    private boolean isResumed = false;

    private final ServiceConnection conn = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName name, IBinder binder) {
            service = ((LanDropService.LocalBinder) binder).getService();
            bound = true;
            service.setUiListener(MainActivity.this);
            service.setUiForeground(isResumed);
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
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            getWindow().setStatusBarColor(Color.parseColor("#111724"));
            getWindow().setNavigationBarColor(Color.parseColor("#111724"));
        }
        setContentView(buildUi());
        switchTab(TAB_DROP);

        Intent svcIntent = new Intent(this, LanDropService.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(svcIntent);
        } else {
            startService(svcIntent);
        }
        bindService(svcIntent, conn, Context.BIND_AUTO_CREATE);
        handleShareIntent(getIntent());
        mainHandler.postDelayed(secretCountdownTicker, 1000);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleShareIntent(intent);
    }

    @Override
    protected void onResume() {
        super.onResume();
        isResumed = true;
        if (service != null) service.setUiForeground(true);
    }

    @Override
    protected void onPause() {
        isResumed = false;
        if (service != null) service.setUiForeground(false);
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        mainHandler.removeCallbacks(secretCountdownTicker);
        if (bound) {
            if (service != null) {
                service.setUiForeground(false);
                service.setUiListener(null);
            }
            unbindService(conn);
            bound = false;
        }
        bg.shutdownNow();
        super.onDestroy();
    }

    /* ==================== SHELL UI BUILDER ==================== */

    private View buildUi() {
        LinearLayout shell = new LinearLayout(this);
        shell.setOrientation(LinearLayout.VERTICAL);
        shell.setBackgroundColor(Color.parseColor("#0B0F17"));
        shell.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // 1. Compact Sticky Top App Bar
        shell.addView(buildTopBar());

        // 2. Main Tab Content Area (4 independent ScrollViews)
        FrameLayout contentFrame = new FrameLayout(this);
        contentFrame.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        tabPages[TAB_DROP] = buildDropTab();
        tabPages[TAB_POOLS] = buildPoolsTab();
        tabPages[TAB_SECRETS] = buildSecretsTab();
        tabPages[TAB_SETTINGS] = buildSettingsTab();

        for (View page : tabPages) {
            contentFrame.addView(page, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        }
        shell.addView(contentFrame);

        // 3. Sticky 4-Tab Bottom Navigation Bar
        shell.addView(buildBottomNav());

        return shell;
    }

    private View buildTopBar() {
        LinearLayout barWrap = new LinearLayout(this);
        barWrap.setOrientation(LinearLayout.VERTICAL);
        barWrap.setBackgroundColor(Color.parseColor("#111724"));

        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(16), dp(36), dp(14), dp(12));

        // App icon badge
        TextView badge = new TextView(this);
        badge.setText("lD");
        badge.setTextColor(Color.WHITE);
        badge.setTextSize(14);
        badge.setTypeface(null, Typeface.BOLD);
        badge.setGravity(Gravity.CENTER);
        GradientDrawable badgeBg = new GradientDrawable(
                GradientDrawable.Orientation.TL_BR,
                new int[]{Color.parseColor("#2563EB"), Color.parseColor("#10B981")});
        badgeBg.setCornerRadius(dp(9));
        badge.setBackground(badgeBg);
        LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(dp(34), dp(34));
        blp.rightMargin = dp(10);
        bar.addView(badge, blp);

        // Title + active network subtitle
        LinearLayout titleCol = new LinearLayout(this);
        titleCol.setOrientation(LinearLayout.VERTICAL);
        titleCol.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView title = new TextView(this);
        title.setText("lanDrop");
        title.setTextColor(Color.WHITE);
        title.setTextSize(17);
        title.setTypeface(null, Typeface.BOLD);
        titleCol.addView(title);

        tvHeaderSub = new TextView(this);
        tvHeaderSub.setText("TLS 1.3 Encrypted");
        tvHeaderSub.setTextColor(Color.parseColor("#60A5FA"));
        tvHeaderSub.setTextSize(11);
        tvHeaderSub.setSingleLine(true);
        tvHeaderSub.setEllipsize(TextUtils.TruncateAt.END);
        titleCol.addView(tvHeaderSub);
        bar.addView(titleCol);

        // 1-Tap Pairing PIN Trigger Button
        btnHeaderPin = makePillButton("PIN · ------", "#172554", "#93C5FD");
        btnHeaderPin.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        btnHeaderPin.setTextSize(12);
        btnHeaderPin.setOnClickListener(v -> showPairingPinDialog());
        bar.addView(btnHeaderPin);

        barWrap.addView(bar);
        barWrap.addView(makeDivider());
        return barWrap;
    }

    private View buildBottomNav() {
        LinearLayout navWrap = new LinearLayout(this);
        navWrap.setOrientation(LinearLayout.VERTICAL);
        navWrap.setBackgroundColor(Color.parseColor("#111724"));
        navWrap.addView(makeDivider());

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setPadding(dp(8), dp(8), dp(8), dp(14));

        String[] icons = new String[]{"⬇", "⇄", "🔒", "⚙"};
        String[] labels = new String[]{"Drop", "Pools", "Secrets", "Settings"};

        for (int i = 0; i < 4; i++) {
            final int tabIdx = i;
            LinearLayout item = new LinearLayout(this);
            item.setOrientation(LinearLayout.VERTICAL);
            item.setGravity(Gravity.CENTER);
            item.setPadding(dp(6), dp(6), dp(6), dp(6));
            LinearLayout.LayoutParams ilp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            ilp.leftMargin = dp(3);
            ilp.rightMargin = dp(3);

            TextView tvIcon = new TextView(this);
            tvIcon.setText(icons[i]);
            tvIcon.setTextSize(16);
            tvIcon.setGravity(Gravity.CENTER);

            TextView tvLbl = new TextView(this);
            tvLbl.setText(labels[i]);
            tvLbl.setTextSize(11);
            tvLbl.setTypeface(null, Typeface.BOLD);
            tvLbl.setGravity(Gravity.CENTER);

            item.addView(tvIcon);
            item.addView(tvLbl);
            item.setOnClickListener(v -> switchTab(tabIdx));

            navItems[i] = item;
            navIcons[i] = tvIcon;
            navLabels[i] = tvLbl;
            row.addView(item, ilp);
        }

        navWrap.addView(row);
        return navWrap;
    }

    private void switchTab(int index) {
        activeTab = index;
        for (int i = 0; i < 4; i++) {
            tabPages[i].setVisibility(i == index ? View.VISIBLE : View.GONE);
            boolean active = (i == index);
            GradientDrawable bg = new GradientDrawable();
            bg.setColor(active ? Color.parseColor("#172554") : Color.TRANSPARENT);
            bg.setCornerRadius(dp(12));
            navItems[i].setBackground(bg);
            int color = active ? Color.parseColor("#60A5FA") : Color.parseColor("#94A3B8");
            navIcons[i].setTextColor(color);
            navLabels[i].setTextColor(color);
        }
        if (index == TAB_POOLS) {
            refreshPoolPills();
            refreshActivePoolCard();
        } else if (index == TAB_SETTINGS) {
            refreshTrustedDevicesList();
        }
    }

    /* ==================== TAB 1: DROP & SEND ==================== */

    private View buildDropTab() {
        ScrollView scroll = new ScrollView(this);
        LinearLayout root = makeTabContainer();

        // Top Action Row: Available Devices + (+ IP) + (Select All)
        LinearLayout topRow = new LinearLayout(this);
        topRow.setOrientation(LinearLayout.HORIZONTAL);
        topRow.setGravity(Gravity.CENTER_VERTICAL);
        topRow.setPadding(0, 0, 0, dp(8));

        TextView heading = makeTabHeading("Drop & Send");
        heading.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        topRow.addView(heading);

        Button btnToggleIp = makePillButton("+ Add IP", "#1E293B", "#E2E8F0");
        btnToggleIp.setOnClickListener(v -> {
            boolean show = addPeerCard.getVisibility() != View.VISIBLE;
            addPeerCard.setVisibility(show ? View.VISIBLE : View.GONE);
            if (show) etPeerHost.requestFocus();
        });
        LinearLayout.LayoutParams ipLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        ipLp.rightMargin = dp(6);
        topRow.addView(btnToggleIp, ipLp);

        btnSelectAll = makePillButton("Select All", "#1E293B", "#93C5FD");
        btnSelectAll.setOnClickListener(v -> {
            List<DiscoveryManager.Peer> paired = new ArrayList<>();
            for (DiscoveryManager.Peer p : currentPeers) if (p.trusted) paired.add(p);
            boolean allSel = !paired.isEmpty();
            for (DiscoveryManager.Peer p : paired) {
                if (!selectedPeerIds.contains(p.deviceId)) { allSel = false; break; }
            }
            if (allSel) selectedPeerIds.clear();
            else for (DiscoveryManager.Peer p : paired) selectedPeerIds.add(p.deviceId);
            onPeersUpdated(currentPeers);
        });
        topRow.addView(btnSelectAll);
        root.addView(topRow);

        // Collapsible Add Peer IP Card
        addPeerCard = makeCard();
        addPeerCard.setVisibility(View.GONE);
        addPeerCard.addView(makeSectionTitle("ADD TAILSCALE (100.X.Y.Z) OR LAN PEER"));
        LinearLayout addRow = new LinearLayout(this);
        addRow.setOrientation(LinearLayout.HORIZONTAL);
        etPeerHost = new EditText(this);
        etPeerHost.setHint("e.g. 100.64.0.5 or 192.168.1.20");
        etPeerHost.setTextColor(Color.WHITE);
        etPeerHost.setHintTextColor(Color.parseColor("#64748B"));
        etPeerHost.setSingleLine(true);
        etPeerHost.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button btnAdd = makeButton("Connect", "#2563EB");
        btnAdd.setOnClickListener(v -> addManualPeer());
        addRow.addView(etPeerHost);
        addRow.addView(btnAdd);
        addPeerCard.addView(addRow);
        root.addView(addPeerCard);

        // Horizontally Scrollable #Tag Groups Bar
        HorizontalScrollView tagScroll = new HorizontalScrollView(this);
        tagScroll.setHorizontalScrollBarEnabled(false);
        tagGroupsContainer = new LinearLayout(this);
        tagGroupsContainer.setOrientation(LinearLayout.HORIZONTAL);
        tagScroll.addView(tagGroupsContainer);
        LinearLayout.LayoutParams tagLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        tagLp.bottomMargin = dp(8);
        root.addView(tagScroll, tagLp);

        // Devices Card
        LinearLayout peersCard = makeCard();
        peersCard.addView(makeSectionTitle("DEVICES (TAP TO SELECT · LONG-PRESS TO TAG)"));
        peersContainer = new LinearLayout(this);
        peersContainer.setOrientation(LinearLayout.VERTICAL);
        peersCard.addView(peersContainer);
        root.addView(peersCard);

        // Drop & Pick Files Card (Supports Split-Screen Drag & Drop + Share Sheet)
        LinearLayout dropCard = makeCard();
        dropCard.addView(makeSectionTitle("SEND FILES"));
        tvSelectedPeer = new TextView(this);
        tvSelectedPeer.setText("Select one or more paired devices above");
        tvSelectedPeer.setTextColor(Color.parseColor("#94A3B8"));
        tvSelectedPeer.setTextSize(13);
        tvSelectedPeer.setPadding(0, dp(2), 0, dp(10));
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

        // Compact Transfer Progress Card
        LinearLayout progCard = makeCard();
        progCard.addView(makeSectionTitle("TRANSFER ACTIVITY"));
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
        tvLog.setPadding(0, dp(6), 0, 0);
        progCard.addView(tvLog);
        root.addView(progCard);

        scroll.addView(root);
        return scroll;
    }

    /* ==================== TAB 2: SYNC POOLS ==================== */

    private View buildPoolsTab() {
        ScrollView scroll = new ScrollView(this);
        LinearLayout root = makeTabContainer();

        // Header + New Pool button
        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(0, 0, 0, dp(10));
        TextView heading = makeTabHeading("Sync Pools");
        heading.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button btnNewPool = makePillButton("+ New Pool", "#2563EB", "#FFFFFF");
        btnNewPool.setOnClickListener(v -> showCreatePoolDialog());
        header.addView(heading);
        header.addView(btnNewPool);
        root.addView(header);

        // Horizontally Scrollable Pool Switcher Pills
        HorizontalScrollView pillsScroll = new HorizontalScrollView(this);
        pillsScroll.setHorizontalScrollBarEnabled(false);
        poolPillsContainer = new LinearLayout(this);
        poolPillsContainer.setOrientation(LinearLayout.HORIZONTAL);
        pillsScroll.addView(poolPillsContainer);
        LinearLayout.LayoutParams plp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        plp.bottomMargin = dp(10);
        root.addView(pillsScroll, plp);

        // Active Pool Config Card
        LinearLayout cfgCard = makeCard();
        LinearLayout nameRow = new LinearLayout(this);
        nameRow.setOrientation(LinearLayout.HORIZONTAL);
        nameRow.setGravity(Gravity.CENTER_VERTICAL);

        LinearLayout metaCol = new LinearLayout(this);
        metaCol.setOrientation(LinearLayout.VERTICAL);
        metaCol.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        tvPoolName = new TextView(this);
        tvPoolName.setText("Default Pool");
        tvPoolName.setTextColor(Color.WHITE);
        tvPoolName.setTextSize(16);
        tvPoolName.setTypeface(null, Typeface.BOLD);
        metaCol.addView(tvPoolName);

        tvPoolScope = new TextView(this);
        tvPoolScope.setTextColor(Color.parseColor("#93C5FD"));
        tvPoolScope.setTextSize(11);
        metaCol.addView(tvPoolScope);
        nameRow.addView(metaCol);

        swPoolSync = new Switch(this);
        swPoolSync.setOnCheckedChangeListener((btn, checked) -> {
            if (updatingPoolUi || service == null) return;
            String pid = service.getPoolSync() != null ? service.getPoolSync().getActivePoolId() : "default";
            ConfigStore.PoolConfig pc = service.getConfig().getPool(pid);
            if (pc != null) {
                pc.enabled = checked;
                service.getConfig().upsertPool(pc);
                refreshPoolPills();
                if (service.getPoolSync() != null) {
                    service.getPoolSync().syncSubPoolsWithConfig();
                    if (checked) bg.execute(() -> service.getPoolSync().syncNow());
                    else service.getPoolSync().emitStatus();
                }
            }
        });
        nameRow.addView(swPoolSync);
        cfgCard.addView(nameRow);

        tvPoolFolder = new TextView(this);
        tvPoolFolder.setTextColor(Color.parseColor("#CBD5E1"));
        tvPoolFolder.setTextSize(12);
        tvPoolFolder.setPadding(0, dp(8), 0, dp(8));
        cfgCard.addView(tvPoolFolder);

        LinearLayout btnRow = new LinearLayout(this);
        btnRow.setOrientation(LinearLayout.HORIZONTAL);
        Button btnPickPool = makeButton("Choose Folder", "#2563EB");
        btnPickPool.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        btnPickPool.setOnClickListener(v -> {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
            startActivityForResult(intent, REQ_PICK_POOL_FOLDER);
        });
        Button btnSyncNow = makeButton("↻ Sync", "#1E293B");
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        slp.leftMargin = dp(6);
        btnSyncNow.setLayoutParams(slp);
        btnSyncNow.setOnClickListener(v -> {
            if (service != null && service.getPoolSync() != null) {
                bg.execute(() -> service.getPoolSync().syncNow(true));
                Toast.makeText(this, "Syncing pool…", Toast.LENGTH_SHORT).show();
            }
        });

        btnRemovePool = makeButton("Remove", "#7F1D1D");
        btnRemovePool.setVisibility(View.GONE);
        LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rlp.leftMargin = dp(6);
        btnRemovePool.setLayoutParams(rlp);
        btnRemovePool.setOnClickListener(v -> {
            if (service == null || service.getPoolSync() == null) return;
            String pid = service.getPoolSync().getActivePoolId();
            if ("default".equals(pid)) return;
            ConfigStore.PoolConfig pc = service.getConfig().getPool(pid);
            String pname = pc != null ? pc.name : pid;
            new AlertDialog.Builder(this)
                    .setTitle("Remove Sync Pool?")
                    .setMessage("Stop syncing \"" + pname + "\"? Your local files will NOT be deleted.")
                    .setPositiveButton("Remove", (d, w) -> {
                        service.getConfig().removePool(pid);
                        service.getPoolSync().syncSubPoolsWithConfig();
                        service.getPoolSync().setActivePoolId("default");
                        refreshPoolPills();
                        refreshActivePoolCard();
                        Toast.makeText(this, "Removed pool \"" + pname + "\"", Toast.LENGTH_SHORT).show();
                    })
                    .setNegativeButton("Cancel", null)
                    .show();
        });

        btnRow.addView(btnPickPool);
        btnRow.addView(btnSyncNow);
        btnRow.addView(btnRemovePool);
        cfgCard.addView(btnRow);

        tvPoolStatus = new TextView(this);
        tvPoolStatus.setText("0 files · Sync OFF");
        tvPoolStatus.setTextColor(Color.parseColor("#94A3B8"));
        tvPoolStatus.setTextSize(12);
        tvPoolStatus.setPadding(0, dp(8), 0, 0);
        cfgCard.addView(tvPoolStatus);
        root.addView(cfgCard);

        // Auto-Discovered Peer Pools Container
        discoveredPoolsContainer = new LinearLayout(this);
        discoveredPoolsContainer.setOrientation(LinearLayout.VERTICAL);
        root.addView(discoveredPoolsContainer);

        // Synced Files Card
        LinearLayout filesCard = makeCard();
        filesCard.addView(makeSectionTitle("SYNCED FILES (FASTCDC DELTA + RESUME)"));
        poolFilesContainer = new LinearLayout(this);
        poolFilesContainer.setOrientation(LinearLayout.VERTICAL);
        filesCard.addView(poolFilesContainer);
        root.addView(filesCard);

        scroll.addView(root);
        return scroll;
    }

    /* ==================== TAB 3: SECRETS VAULT ==================== */

    private View buildSecretsTab() {
        ScrollView scroll = new ScrollView(this);
        LinearLayout root = makeTabContainer();

        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(0, 0, 0, dp(8));

        TextView heading = makeTabHeading("Secrets Vault");
        heading.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button btnSendSecret = makePillButton("+ Send Secret", "#2563EB", "#FFFFFF");
        btnSendSecret.setOnClickListener(v -> showSendSecretDialog());
        header.addView(heading);
        header.addView(btnSendSecret);
        root.addView(header);

        TextView securityBanner = new TextView(this);
        securityBanner.setText("TLS 1.3 + AES-256-GCM · RAM-only (zero disk writes) · Biometric / PIN gated");
        securityBanner.setTextColor(Color.parseColor("#34D399"));
        securityBanner.setTextSize(11);
        securityBanner.setPadding(dp(12), dp(8), dp(12), dp(8));
        GradientDrawable sbBg = new GradientDrawable();
        sbBg.setColor(Color.parseColor("#0D2620"));
        sbBg.setCornerRadius(dp(10));
        sbBg.setStroke(dp(1), Color.parseColor("#134E4A"));
        securityBanner.setBackground(sbBg);
        LinearLayout.LayoutParams sblp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        sblp.bottomMargin = dp(12);
        root.addView(securityBanner, sblp);

        LinearLayout vaultCard = makeCard();
        vaultCard.addView(makeSectionTitle("ACTIVE SECRETS IN MEMORY"));
        secretsContainer = new LinearLayout(this);
        secretsContainer.setOrientation(LinearLayout.VERTICAL);
        vaultCard.addView(secretsContainer);
        root.addView(vaultCard);

        renderSecretsList(currentSecrets);

        scroll.addView(root);
        return scroll;
    }

    /* ==================== TAB 4: SETTINGS ==================== */

    private View buildSettingsTab() {
        ScrollView scroll = new ScrollView(this);
        LinearLayout root = makeTabContainer();

        TextView heading = makeTabHeading("Settings");
        heading.setPadding(0, 0, 0, dp(10));
        root.addView(heading);

        // Card 1: Device Identity & Tags
        LinearLayout idCard = makeCard();
        idCard.addView(makeSectionTitle("DEVICE IDENTITY & TAGS"));
        LinearLayout nameRow = new LinearLayout(this);
        nameRow.setOrientation(LinearLayout.HORIZONTAL);
        etDeviceName = new EditText(this);
        etDeviceName.setHint("Device name");
        etDeviceName.setTextColor(Color.WHITE);
        etDeviceName.setHintTextColor(Color.parseColor("#64748B"));
        etDeviceName.setSingleLine(true);
        etDeviceName.setEnabled(false);
        etDeviceName.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        btnSaveName = makeButton("Save", "#1E293B");
        btnSaveName.setVisibility(View.GONE);
        btnEditName = makeButton("✎", "#1E293B");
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
        idCard.addView(nameRow);

        TextView tagsLbl = makeSectionTitle("BROADCAST TAGS / GROUPS (COMMA-SEPARATED)");
        tagsLbl.setPadding(0, dp(10), 0, dp(4));
        idCard.addView(tagsLbl);
        LinearLayout tagsRow = new LinearLayout(this);
        tagsRow.setOrientation(LinearLayout.HORIZONTAL);
        etDeviceTags = new EditText(this);
        etDeviceTags.setHint("e.g. phones, personal, work");
        etDeviceTags.setTextColor(Color.WHITE);
        etDeviceTags.setHintTextColor(Color.parseColor("#64748B"));
        etDeviceTags.setSingleLine(true);
        etDeviceTags.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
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
        idCard.addView(tagsRow);
        root.addView(idCard);

        // Card 2: Network & Bind Interface
        LinearLayout netCard = makeCard();
        netCard.addView(makeSectionTitle("NETWORK & BIND INTERFACE"));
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
        netCard.addView(spBindInterface);

        tvSettingsAddresses = new TextView(this);
        tvSettingsAddresses.setTextColor(Color.parseColor("#93C5FD"));
        tvSettingsAddresses.setTextSize(12);
        tvSettingsAddresses.setTypeface(Typeface.MONOSPACE);
        tvSettingsAddresses.setPadding(0, dp(8), 0, dp(6));
        netCard.addView(tvSettingsAddresses);

        tvFingerprint = new TextView(this);
        tvFingerprint.setTextColor(Color.parseColor("#94A3B8"));
        tvFingerprint.setTextSize(11);
        tvFingerprint.setTypeface(Typeface.MONOSPACE);
        netCard.addView(tvFingerprint);
        root.addView(netCard);

        // Card 3: Drop Folder
        LinearLayout folderCard = makeCard();
        folderCard.addView(makeSectionTitle("DROP FOLDER (RECEIVED FILES)"));
        tvDropFolder = new TextView(this);
        tvDropFolder.setTextColor(Color.parseColor("#E2E8F0"));
        tvDropFolder.setTextSize(13);
        tvDropFolder.setPadding(0, dp(2), 0, dp(8));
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

        // Card 4: Trusted Devices (Pinned TLS)
        LinearLayout trustedCard = makeCard();
        trustedCard.addView(makeSectionTitle("TRUSTED DEVICES (PINNED TLS)"));
        trustedDevicesContainer = new LinearLayout(this);
        trustedDevicesContainer.setOrientation(LinearLayout.VERTICAL);
        trustedCard.addView(trustedDevicesContainer);
        root.addView(trustedCard);

        scroll.addView(root);
        return scroll;
    }

    /* ==================== PAIRING PIN DIALOG ==================== */

    private void showPairingPinDialog() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_HORIZONTAL);
        box.setPadding(dp(20), dp(16), dp(20), dp(8));

        TextView hint = new TextView(this);
        hint.setText("Enter this 6-digit PIN on macOS, Windows, Linux, or Android to pair over TLS 1.3:");
        hint.setTextSize(13);
        hint.setGravity(Gravity.CENTER);
        box.addView(hint);

        TextView pinView = new TextView(this);
        pinView.setText(currentPin);
        pinView.setTextColor(Color.parseColor("#2563EB"));
        pinView.setTextSize(34);
        pinView.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        pinView.setPadding(0, dp(14), 0, dp(10));
        box.addView(pinView);

        if (service != null) {
            TextView fp = new TextView(this);
            fp.setText("TLS Fingerprint:\n" + service.getFingerprint());
            fp.setTextSize(11);
            fp.setTypeface(Typeface.MONOSPACE);
            fp.setGravity(Gravity.CENTER);
            box.addView(fp);
        }

        AlertDialog dlg = new AlertDialog.Builder(this)
                .setTitle("Pairing PIN")
                .setView(box)
                .setNeutralButton("New PIN", null)
                .setPositiveButton("Done", null)
                .create();
        dlg.setOnShowListener(d -> {
            Button btnRegen = dlg.getButton(AlertDialog.BUTTON_NEUTRAL);
            btnRegen.setOnClickListener(v -> {
                if (service != null) {
                    currentPin = service.regeneratePin();
                    pinView.setText(currentPin);
                    btnHeaderPin.setText("PIN · " + currentPin);
                }
            });
        });
        dlg.show();
    }

    /* ==================== STATE REFRESH & HELPERS ==================== */

    private List<DiscoveryManager.Peer> getSelectedPairedPeers() {
        List<DiscoveryManager.Peer> out = new ArrayList<>();
        for (DiscoveryManager.Peer p : currentPeers) {
            if (p.trusted && selectedPeerIds.contains(p.deviceId)) out.add(p);
        }
        return out;
    }

    private void updateSelectedSummary() {
        List<DiscoveryManager.Peer> sel = getSelectedPairedPeers();
        List<DiscoveryManager.Peer> paired = new ArrayList<>();
        for (DiscoveryManager.Peer p : currentPeers) if (p.trusted) paired.add(p);
        if (btnSelectAll != null) {
            btnSelectAll.setText(!paired.isEmpty() && sel.size() == paired.size() ? "Clear" : "Select All");
        }
        if (sel.isEmpty()) {
            tvSelectedPeer.setText("Select one or more paired devices above, then pick or drop files");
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
            switchTab(TAB_DROP);
            pendingSharedUris = uris;
            List<DiscoveryManager.Peer> targets = getSelectedPairedPeers();
            if (!targets.isEmpty()) {
                sendUrisToPeers(targets, uris);
                pendingSharedUris = new ArrayList<>();
            } else {
                Toast.makeText(this, uris.size() + " shared file(s) ready — select device(s) and tap Pick Files to Send", Toast.LENGTH_LONG).show();
            }
        }
    }

    private void refreshUiFromService() {
        if (service == null) return;
        runOnUiThread(() -> {
            ConfigStore cfg = service.getConfig();
            etDeviceName.setText(cfg.getDeviceName());
            etDeviceTags.setText(String.join(", ", cfg.getDeviceTags()));
            currentPin = service.getPin();
            btnHeaderPin.setText("PIN · " + currentPin);
            tvDropFolder.setText(cfg.getDropFolderLabel());
            swAutoAccept.setChecked(cfg.isAutoAccept());
            tvFingerprint.setText("TLS Fingerprint:\n" + service.getFingerprint());

            refreshPoolPills();
            refreshActivePoolCard();
            refreshTrustedDevicesList();

            List<DiscoveryManager.LocalAddress> addrs = DiscoveryManager.getLocalAddresses();
            StringBuilder sb = new StringBuilder();
            String primarySummary = "TLS 1.3 · Port " + cfg.getPort();
            List<String> labels = new ArrayList<>();
            bindValues.clear();
            labels.add("All Interfaces (LAN + Tailscale)");
            bindValues.add("0.0.0.0");

            for (DiscoveryManager.LocalAddress a : addrs) {
                if (sb.length() > 0) sb.append("\n");
                String tag = a.isTailscale ? "Tailscale: " : "LAN: ";
                sb.append(tag).append(a.ip).append(":").append(cfg.getPort());
                labels.add(tag + a.ip);
                bindValues.add(a.ip);
                if (a.isTailscale) {
                    primarySummary = "Tailscale · " + a.ip + ":" + cfg.getPort();
                } else if (primarySummary.startsWith("TLS 1.3")) {
                    primarySummary = "LAN · " + a.ip + ":" + cfg.getPort();
                }
            }
            if (sb.length() == 0) sb.append("Port ").append(cfg.getPort());
            tvSettingsAddresses.setText(sb.toString());
            tvHeaderSub.setText(primarySummary);

            updatingSpinner = true;
            ArrayAdapter<String> adapter = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item, labels);
            adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
            spBindInterface.setAdapter(adapter);
            int idx = bindValues.indexOf(cfg.getBindAddress());
            spBindInterface.setSelection(idx >= 0 ? idx : 0);
            updatingSpinner = false;
        });
    }

    private void refreshPoolPills() {
        if (service == null || poolPillsContainer == null) return;
        poolPillsContainer.removeAllViews();
        List<ConfigStore.PoolConfig> pools = service.getConfig().getPools();
        String activeId = service.getPoolSync() != null ? service.getPoolSync().getActivePoolId() : "default";

        for (ConfigStore.PoolConfig pc : pools) {
            boolean isActive = pc.id.equals(activeId);
            String dot = pc.enabled ? "● " : "○ ";
            Button pill = makePillButton(
                    dot + pc.name,
                    isActive ? "#2563EB" : "#141B29",
                    isActive ? "#FFFFFF" : (pc.enabled ? "#34D399" : "#CBD5E1"));
            pill.setOnClickListener(v -> {
                if (service != null && service.getPoolSync() != null) {
                    service.getPoolSync().setActivePoolId(pc.id);
                }
                refreshPoolPills();
                refreshActivePoolCard();
            });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.rightMargin = dp(8);
            poolPillsContainer.addView(pill, lp);
        }
    }

    private void refreshActivePoolCard() {
        if (service == null) return;
        updatingPoolUi = true;
        String pid = service.getPoolSync() != null ? service.getPoolSync().getActivePoolId() : "default";
        ConfigStore.PoolConfig pc = service.getConfig().getPool(pid);
        if (pc != null) {
            tvPoolName.setText(pc.name);
            swPoolSync.setChecked(pc.enabled);
            tvPoolFolder.setText(pc.folderLabel);
            String scope = ("tags".equals(pc.syncMode) && !pc.tags.isEmpty())
                    ? ("Tags: #" + String.join(" #", pc.tags))
                    : "Scope: All Paired Devices";
            tvPoolScope.setText("id: " + pc.id + " · " + scope);
            btnRemovePool.setVisibility("default".equals(pc.id) ? View.GONE : View.VISIBLE);
        }
        updatingPoolUi = false;
    }

    private void refreshTrustedDevicesList() {
        if (service == null || trustedDevicesContainer == null) return;
        trustedDevicesContainer.removeAllViews();
        List<ConfigStore.TrustedDevice> list = service.getConfig().listTrustedDevices();
        if (list.isEmpty()) {
            TextView empty = new TextView(this);
            empty.setText("No paired devices yet");
            empty.setTextColor(Color.parseColor("#64748B"));
            empty.setTextSize(12);
            trustedDevicesContainer.addView(empty);
            return;
        }
        for (ConfigStore.TrustedDevice dev : list) {
            LinearLayout row = new LinearLayout(this);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setPadding(dp(10), dp(8), dp(10), dp(8));
            GradientDrawable rbg = new GradientDrawable();
            rbg.setColor(Color.parseColor("#0B0F17"));
            rbg.setCornerRadius(dp(8));
            row.setBackground(rbg);

            TextView tv = new TextView(this);
            tv.setText(dev.name + "  ·  " + (dev.platform != null ? dev.platform : "Device"));
            tv.setTextColor(Color.parseColor("#E2E8F0"));
            tv.setTextSize(13);
            tv.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

            Button btnRevoke = makePillButton("Revoke", "#7F1D1D", "#FECACA");
            btnRevoke.setOnClickListener(v -> {
                service.getConfig().removeTrustedDevice(dev.deviceId);
                if (service.getDiscovery() != null) service.getDiscovery().refreshTrustFlags();
                refreshTrustedDevicesList();
                Toast.makeText(this, "Revoked trust for " + dev.name, Toast.LENGTH_SHORT).show();
            });
            row.addView(tv);
            row.addView(btnRevoke);
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.topMargin = dp(6);
            trustedDevicesContainer.addView(row, lp);
        }
    }

    /* ==================== ACTIONS & DIALOGS ==================== */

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
                    addPeerCard.setVisibility(View.GONE);
                    if (p.trusted) selectedPeerIds.add(p.deviceId);
                    updateSelectedSummary();
                    Toast.makeText(this, "Connected to " + p.name, Toast.LENGTH_SHORT).show();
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
                                refreshTrustedDevicesList();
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
        Toast.makeText(this, "Sending " + uris.size() + " file(s) to " + peers.size() + " device(s)…", Toast.LENGTH_SHORT).show();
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
                    refreshPoolPills();
                    refreshActivePoolCard();
                    Toast.makeText(this, "Created pool \"" + name + "\"", Toast.LENGTH_SHORT).show();
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void showSendSecretDialog() {
        List<DiscoveryManager.Peer> targets = getSelectedPairedPeers();
        if (targets.isEmpty()) {
            // Auto-fall back to all paired online peers if user went directly to Secrets tab
            for (DiscoveryManager.Peer p : currentPeers) if (p.trusted) targets.add(p);
        }
        if (targets.isEmpty()) {
            Toast.makeText(this, "No paired devices online yet — pair a device in the Drop tab first", Toast.LENGTH_LONG).show();
            return;
        }

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(16), dp(8), dp(16), dp(8));

        TextView tvTargets = new TextView(this);
        StringBuilder tNames = new StringBuilder("To: ");
        for (int i = 0; i < targets.size(); i++) {
            if (i > 0) tNames.append(", ");
            tNames.append(targets.get(i).name);
        }
        tvTargets.setText(tNames.toString());
        tvTargets.setTextSize(12);
        tvTargets.setPadding(0, 0, 0, dp(6));
        box.addView(tvTargets);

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

        final List<DiscoveryManager.Peer> finalTargets = targets;
        new AlertDialog.Builder(this)
                .setTitle("Send Encrypted Secret")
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
                    for (DiscoveryManager.Peer peer : finalTargets) {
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
                refreshPoolPills();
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

    /* ==================== SERVICE UI CALLBACKS ==================== */

    @Override
    public void onPeersUpdated(List<DiscoveryManager.Peer> peers) {
        currentPeers = peers;
        runOnUiThread(() -> {
            // #Tag group pills
            tagGroupsContainer.removeAllViews();
            Map<String, List<DiscoveryManager.Peer>> tagMap = new TreeMap<>();
            for (DiscoveryManager.Peer p : peers) {
                if (!p.trusted) continue;
                for (String t : p.tags) {
                    tagMap.computeIfAbsent(t, k -> new ArrayList<>()).add(p);
                }
            }
            for (Map.Entry<String, List<DiscoveryManager.Peer>> en : tagMap.entrySet()) {
                boolean allSel = !en.getValue().isEmpty();
                for (DiscoveryManager.Peer m : en.getValue()) {
                    if (!selectedPeerIds.contains(m.deviceId)) { allSel = false; break; }
                }
                Button gp = makePillButton(
                        "#" + en.getKey() + " (" + en.getValue().size() + ")",
                        allSel ? "#2563EB" : "#141B29",
                        allSel ? "#FFFFFF" : "#93C5FD");
                gp.setOnClickListener(v -> {
                    selectedPeerIds.clear();
                    for (DiscoveryManager.Peer m : en.getValue()) selectedPeerIds.add(m.deviceId);
                    updateSelectedSummary();
                    onPeersUpdated(currentPeers);
                    Toast.makeText(this, "Selected #" + en.getKey() + " group", Toast.LENGTH_SHORT).show();
                });
                LinearLayout.LayoutParams glp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                glp.rightMargin = dp(6);
                tagGroupsContainer.addView(gp, glp);
            }

            // Device list
            peersContainer.removeAllViews();
            if (peers.isEmpty()) {
                TextView empty = new TextView(this);
                empty.setText("Scanning LAN… For Tailscale, tap + Add IP above and enter their 100.x.y.z IP.");
                empty.setTextColor(Color.parseColor("#64748B"));
                empty.setPadding(0, dp(6), 0, dp(6));
                peersContainer.addView(empty);
                updateSelectedSummary();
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
                    if (selectedPeerIds.contains(p.deviceId)) selectedPeerIds.remove(p.deviceId);
                    else selectedPeerIds.add(p.deviceId);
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
        currentPin = pin;
        runOnUiThread(() -> btnHeaderPin.setText("PIN · " + pin));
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
                    ? String.format(Locale.US, "%.1f MB", totalBytes / (1024.0 * 1024.0))
                    : (totalBytes / 1024) + " KB";
            tvPoolStatus.setText(activeFiles.size() + " file(s) (" + sizeLabel + ") · " + statusText);
            refreshPoolPills();

            // Auto-discovered peer pools
            discoveredPoolsContainer.removeAllViews();
            if (service != null && service.getPoolSync() != null) {
                List<PoolSyncManager.DiscoveredPool> disc = service.getPoolSync().getDiscoveredPools();
                for (PoolSyncManager.DiscoveredPool dpItem : disc) {
                    LinearLayout dRow = new LinearLayout(this);
                    dRow.setOrientation(LinearLayout.HORIZONTAL);
                    dRow.setGravity(Gravity.CENTER_VERTICAL);
                    dRow.setPadding(dp(12), dp(10), dp(12), dp(10));
                    GradientDrawable dbg = new GradientDrawable();
                    dbg.setColor(Color.parseColor("#172554"));
                    dbg.setCornerRadius(dp(12));
                    dbg.setStroke(dp(1), Color.parseColor("#2563EB"));
                    dRow.setBackground(dbg);
                    TextView dTv = new TextView(this);
                    String tStr = dpItem.tags.isEmpty() ? "" : (" #" + String.join(" #", dpItem.tags));
                    dTv.setText("Peer Pool: " + dpItem.name + " (" + dpItem.fromName + ")" + tStr);
                    dTv.setTextColor(Color.parseColor("#DBEAFE"));
                    dTv.setTextSize(12);
                    dTv.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
                    Button btnJoin = makePillButton("Join", "#2563EB", "#FFFFFF");
                    btnJoin.setOnClickListener(v -> {
                        pendingJoinPool = dpItem;
                        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
                        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
                        startActivityForResult(intent, REQ_JOIN_POOL_FOLDER);
                    });
                    dRow.addView(dTv);
                    dRow.addView(btnJoin);
                    LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                    dlp.bottomMargin = dp(10);
                    discoveredPoolsContainer.addView(dRow, dlp);
                }
            }

            // Pool Files list
            poolFilesContainer.removeAllViews();
            if (activeFiles.isEmpty()) {
                TextView empty = new TextView(this);
                empty.setText("No files in this pool yet. Enable Sync or add files to your pool folder.");
                empty.setTextColor(Color.parseColor("#64748B"));
                empty.setTextSize(12);
                poolFilesContainer.addView(empty);
                return;
            }
            for (PoolSyncManager.PoolEntry f : activeFiles) {
                LinearLayout row = new LinearLayout(this);
                row.setOrientation(LinearLayout.HORIZONTAL);
                row.setGravity(Gravity.CENTER_VERTICAL);
                row.setPadding(dp(10), dp(8), dp(10), dp(8));
                GradientDrawable rowBg = new GradientDrawable();
                rowBg.setColor(Color.parseColor("#0B0F17"));
                rowBg.setCornerRadius(dp(9));
                row.setBackground(rowBg);

                TextView tvName = new TextView(this);
                tvName.setText(f.relPath);
                tvName.setTextColor(Color.parseColor("#E2E8F0"));
                tvName.setTextSize(12);
                tvName.setSingleLine(true);
                tvName.setEllipsize(TextUtils.TruncateAt.MIDDLE);
                tvName.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

                Button btnShow = makePillButton("Show", "#1E293B", "#93C5FD");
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

                Button btnDel = makePillButton("Delete", "#7F1D1D", "#FECACA");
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
        currentSecrets = secrets != null ? new ArrayList<>(secrets) : new ArrayList<>();
        runOnUiThread(() -> {
            navLabels[TAB_SECRETS].setText(currentSecrets.isEmpty() ? "Secrets" : "Secrets (" + currentSecrets.size() + ")");
            renderSecretsList(currentSecrets);
        });
    }

    private void renderSecretsList(List<SecretVault.SecretMeta> secrets) {
        if (secretsContainer == null) return;
        secretsContainer.removeAllViews();
        if (secrets == null || secrets.isEmpty()) {
            TextView empty = new TextView(this);
            empty.setText("No active secrets in RAM. Received passwords auto-expire and never touch disk.");
            empty.setTextColor(Color.parseColor("#64748B"));
            empty.setTextSize(12);
            empty.setPadding(0, dp(4), 0, 0);
            secretsContainer.addView(empty);
            return;
        }
        long now = System.currentTimeMillis();
        for (SecretVault.SecretMeta s : secrets) {
            long remSec = Math.max(0, (s.expiresAt - now) / 1000);
            LinearLayout row = new LinearLayout(this);
            row.setOrientation(LinearLayout.VERTICAL);
            row.setPadding(dp(12), dp(10), dp(12), dp(10));
            GradientDrawable rbg = new GradientDrawable();
            rbg.setColor(Color.parseColor("#0B0F17"));
            rbg.setCornerRadius(dp(10));
            row.setBackground(rbg);

            TextView tvHead = new TextView(this);
            tvHead.setText("🔒 " + s.label + "  ·  " + (remSec / 60) + "m " + (remSec % 60) + "s" + (s.burnAfterRead ? " · 🔥 Burn" : ""));
            tvHead.setTextColor(Color.WHITE);
            tvHead.setTextSize(13);
            tvHead.setTypeface(null, Typeface.BOLD);
            row.addView(tvHead);

            TextView tvSub = new TextView(this);
            tvSub.setText("From " + s.fromName + " · ••••••••••••");
            tvSub.setTextColor(Color.parseColor("#94A3B8"));
            tvSub.setTextSize(12);
            tvSub.setPadding(0, dp(2), 0, dp(8));
            row.addView(tvSub);

            LinearLayout btnRow = new LinearLayout(this);
            btnRow.setOrientation(LinearLayout.HORIZONTAL);

            Button btnReveal = makePillButton("👁 Reveal", "#1E293B", "#E2E8F0");
            btnReveal.setOnClickListener(v -> requestDeviceAuthForSecret(s.secretId, "reveal"));

            Button btnCopy = makePillButton("Copy", "#2563EB", "#FFFFFF");
            LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            clp.leftMargin = dp(6);
            btnCopy.setLayoutParams(clp);
            btnCopy.setOnClickListener(v -> requestDeviceAuthForSecret(s.secretId, "copy"));

            Button btnBurn = makePillButton("Burn", "#7F1D1D", "#FECACA");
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
            lp.topMargin = dp(8);
            secretsContainer.addView(row, lp);
        }
    }

    @Override
    public void onSecretReceived(SecretVault.SecretMeta meta) {
        runOnUiThread(() -> Toast.makeText(this, "🔒 Received encrypted secret \"" + meta.label + "\" from " + meta.fromName, Toast.LENGTH_LONG).show());
    }

    @Override
    public void onLog(String msg) {
        runOnUiThread(() -> tvLog.setText(msg));
    }

    /* ==================== UI STYLE PRIMITIVES ==================== */

    private LinearLayout makeTabContainer() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(14), dp(14), dp(14), dp(20));
        return root;
    }

    private TextView makeTabHeading(String text) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextColor(Color.WHITE);
        tv.setTextSize(20);
        tv.setTypeface(null, Typeface.BOLD);
        return tv;
    }

    private View makeDivider() {
        View d = new View(this);
        d.setBackgroundColor(Color.parseColor("#1F2A40"));
        d.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1)));
        return d;
    }

    private LinearLayout makeCard() {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        int p = dp(14);
        card.setPadding(p, p, p, p);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.parseColor("#141B29"));
        bg.setCornerRadius(dp(14));
        bg.setStroke(dp(1), Color.parseColor("#23304A"));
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
        gd.setCornerRadius(dp(10));
        b.setBackground(gd);
        b.setPadding(dp(14), dp(10), dp(14), dp(10));
        return b;
    }

    private Button makePillButton(String text, String bgHex, String textHex) {
        Button b = new Button(this);
        b.setText(text);
        b.setTextColor(Color.parseColor(textHex));
        b.setTextSize(12);
        b.setAllCaps(false);
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setMinWidth(0);
        b.setMinimumWidth(0);
        GradientDrawable gd = new GradientDrawable();
        gd.setColor(Color.parseColor(bgHex));
        gd.setCornerRadius(dp(18));
        b.setBackground(gd);
        b.setPadding(dp(12), dp(7), dp(12), dp(7));
        return b;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
