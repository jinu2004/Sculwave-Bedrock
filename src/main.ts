import { world, system, Player, ItemStack, ItemLockMode } from '@minecraft/server';
import { BackendConnection, BackendPlayerPayload, VoiceStatePayload, VerifyRequestPayload } from './backend/BackendConnection';
import { versionInfo } from './version';
import { BackendConfig } from './generated/config';
import { ActionFormData, ModalFormData, FormCancelationReason } from "@minecraft/server-ui";
import { ICON, COLOR, formTitle, line, body, button, backButton } from "./ui";
import {
    TRANSPORT_KIND, describeTransport, handleTransportScriptEvent, isTransportPlayer,
    onTransportPlayerLeave, onTransportPlayerSpawn, transportAdminCommand,
} from './generated/transport';



const MENU_ITEM_ID = "prox:sculwave_mic";
const ACTIVATION_KEY_PROPERTY = "sculwave:activationKey";
const INSTANCE_ID_PROPERTY = "sculwave:instance";
const BACKEND_ID_PROPERTY = "sculwave:backend";
const SERVER_NAME_PROPERTY = "sculwave:serverName";
const BEDROCK_PLATFORM = "bedrock";
const MINECRAFT_VERSION = "1.26.60";

let serverRoomCode = "";
let instanceId = "";
let backendId = "";
let heartbeatIntervalMs = 1000;
let lastHeartbeatAt = 0;
let backendConnection: BackendConnection | undefined;
let initializationInProgress = false;
let activationRetryScheduled = false;
// Custom glyphs from RP/font/glyph_E4.png
const MIC_IDLE_ICON = "\uE400";
const MIC_MUTED_ICON = "\uE401";
const MIC_SPEAKING_ICON = "\uE402";

const SERVER_URL_PROPERTY = "sculwave:serverUrl";
const VOICE_ENABLED_PROPERTY = "sculwave:voiceEnabled";
const ENTRY_POINT_PROPERTY = "sculwave:entryPoint";
const ENTRY_PRIORITY_PROPERTY = "sculwave:entryPointPriority";

function getServerUrl(): string {
    return (
        (world.getDynamicProperty(SERVER_URL_PROPERTY) as string | undefined)
        ?? BackendConfig.serverUrl
    ).trim();
}







interface PlayerSettings {
    isMuted: boolean;
    groupId: string | null;
}

interface PartyData {
    owner: string;
    members: Set<string>;
    /** Private call: only party members hear each other and nobody else hears them. */
    private: boolean;
}

interface PartyInvite {
    partyId: string;
    owner: string;
}

const parties = new Map<string, PartyData>();

const pendingInvites = new Map<string, PartyInvite[]>();

const playerSettings = new Map<string, PlayerSettings>()


const voiceStates = new Map<string, VoiceStatePayload>();

// --- Identity confirmation -------------------------------------------------------------------
// When someone joins voice from a new device, the server asks the real player to confirm it.
// A form opens on that player's screen (Allow / Deny). Only the real player sees it, so this proves
// it is them. Typing !allow or !deny in chat still works as a fallback.
type PendingVerify = { id: string; expires: number };
const pendingVerify = new Map<string, PendingVerify>();

function handleVerifyRequest(req: VerifyRequestPayload): void {
    const player = world.getAllPlayers().find((p) => p.name.toLowerCase() === req.gamertag.toLowerCase());
    if (!player) return;

    const expires = Date.now() + req.ttl * 1000;
    pendingVerify.set(player.name.toLowerCase(), { id: req.id, expires });
    const label = req.label.replace(/[^A-Za-z0-9 ]/g, "").slice(0, 32) || "a device";
    system.run(() => void showVerifyForm(player, req.id, label, expires));
}

const sleepTicks = (ticks: number) => new Promise<void>((resolve) => system.runTimeout(resolve, ticks));

async function showVerifyForm(player: Player, id: string, label: string, expires: number): Promise<void> {
    const key = player.name.toLowerCase();

    const form = new ActionFormData()
        .title(formTitle("Confirm Voice Chat"))
        .body(body(
            [
                `§fSomeone is trying to join voice chat as you.`,
                line("From", `§e${label}`),
            ],
            "Only allow it if it is you. If it is not you, press Deny."
        ));
    button(form, "Allow", "good", ICON.accept);
    button(form, "Deny", "danger", ICON.reject);

    while (Date.now() < expires) {
        const current = pendingVerify.get(key);
        if (!current || current.id !== id) return; // already answered (for example in chat) or replaced

        let result;
        try {
            result = await form.show(player);
        } catch {
            return; // the player left
        }

        if (result.canceled) {
            // Chat, another menu or a loading screen is open: try again in a second.
            if (result.cancelationReason === FormCancelationReason.UserBusy) {
                await sleepTicks(20);
                continue;
            }
            // The player closed the form without choosing.
            player.sendMessage("§e[SculWave]§r Not answered. Type §a!allow§r or §c!deny§r in chat, or ignore it to cancel.");
            return;
        }

        const pending = pendingVerify.get(key);
        if (!pending || pending.id !== id) return;
        pendingVerify.delete(key);
        finishVerify(player, pending, result.selection === 0);
        return;
    }
}

/** Sends the answer to the server and tells the player what happened. */
function finishVerify(player: Player, pending: PendingVerify, approved: boolean): void {
    const expired = Date.now() > pending.expires;
    system.run(() => {
        if (expired) {
            player.sendMessage("§e[SculWave]§r That request expired. Join again from the app.");
            return;
        }
        const sent = backendConnection?.sendVerifyResponse(pending.id, player.name, approved) === true;
        player.sendMessage(
            !sent
                ? "§c[SculWave]§r Could not reach the voice server. Try again."
                : approved
                    ? "§a[SculWave]§r Device allowed. You can join voice chat now."
                    : "§e[SculWave]§r Device denied."
        );
    });
}

/** Fallback: "!allow" / "!deny" in chat. Returns true when the message was an answer. */
function handleVerifyChat(sender: Player, message: string): boolean {
    const text = message.trim().toLowerCase();
    if (text !== "!allow" && text !== "!deny") return false;

    const key = sender.name.toLowerCase();
    const pending = pendingVerify.get(key);
    if (!pending) return false; // nothing to answer, treat it as normal chat
    pendingVerify.delete(key);

    finishVerify(sender, pending, text === "!allow");
    return true;
}

type ChatEvent = { sender: Player; message: string; cancel?: boolean };
type ChatSignal = { subscribe(cb: (e: ChatEvent) => void): unknown };
const beforeChat = (world.beforeEvents as unknown as { chatSend?: ChatSignal }).chatSend;
const afterChat = (world.afterEvents as unknown as { chatSend?: ChatSignal }).chatSend;
if (beforeChat) {
    // Hide the answer from other players' chat when this version allows it.
    beforeChat.subscribe((e) => {
        if (handleVerifyChat(e.sender, e.message)) e.cancel = true;
    });
} else {
    afterChat?.subscribe((e) => void handleVerifyChat(e.sender, e.message));
}


function ensureMic(player: Player): void {
    if (!player.isValid || isVoiceBanned(player.name) || isTransportPlayer(player.name)) return;

    const inv = player.getComponent("minecraft:inventory")?.container;
    if (!inv) return;

    let found = false;

    for (let i = 0; i < inv.size; i++) {
        const item = inv.getItem(i);
        if (item?.typeId !== MENU_ITEM_ID) continue;

        if (found) {               // remove duplicate copies
            inv.setItem(i, undefined);
            continue;
        }
        found = true;

        if (item.lockMode !== ItemLockMode.inventory || !item.keepOnDeath) {
            item.lockMode = ItemLockMode.inventory;
            item.keepOnDeath = true;
            inv.setItem(i, item);  // write the changed item back
        }
    }

    if (!found) {
        const mic = new ItemStack(MENU_ITEM_ID, 1);
        mic.lockMode = ItemLockMode.inventory;
        mic.keepOnDeath = true;
        inv.addItem(mic);
    }
}





function isPrivateCall(settings: PlayerSettings): boolean {
    return !!settings.groupId && parties.get(settings.groupId)?.private === true;
}

function getMicIcon(player: Player): string {
    const state = voiceStates.get(player.name.toLowerCase());

    if (getPlayerSettings(player).isMuted || (state?.connected && state.muted)) return MIC_MUTED_ICON;
    // In a private call the "speaking" icon is not shown, so people outside cannot see when the party talks.
    if (state?.connected && state.speaking && !isPrivateCall(getPlayerSettings(player))) return MIC_SPEAKING_ICON;
    if (state?.connected) return MIC_IDLE_ICON;
    return ""; // not connected to the web app
}
const hudIcon = new Map<string, string>();


function updateHud(player: Player): void {
    const icon = getMicIcon(player);
    const prev = hudIcon.get(player.name) ?? "";

    if (icon === prev) return;      // nothing changed: do nothing

    hudIcon.set(player.name, icon);
    if (icon) player.onScreenDisplay.setActionBar(icon);   // show once, it fades by itself
}


function updateNameTag(player: Player): void {
    const icon = getMicIcon(player);
    const tag = icon ? `${icon} ${player.name}` : player.name;
    if (player.nameTag !== tag) player.nameTag = tag;

    updateHud(player);
}

function handleVoiceState(state: VoiceStatePayload): void {
    const key = state.gamertag.toLowerCase();

    if (state.connected) voiceStates.set(key, state);
    else voiceStates.delete(key);

    const player = world.getAllPlayers().find(p => p.name.toLowerCase() === key);
    if (player && !isVoiceBanned(player.name)) updateNameTag(player);
}

function resetVoiceStates(): void {
    voiceStates.clear();
    for (const player of world.getAllPlayers()) {
        if (!isVoiceBanned(player.name) && !isTransportPlayer(player.name)) updateNameTag(player);
    }
}



function createParty(player: Player) {

    const settings = getPlayerSettings(player);

    if (settings.groupId) {
        player.sendMessage("§c[Sculwave] Leave your current party first.");
        return;
    }

    const partyId = Math.random().toString(36).substring(2, 10);

    parties.set(partyId, {
        owner: player.name,
        members: new Set([player.name]),
        private: false
    });
    settings.groupId = partyId;
    player.sendMessage(`§a[Sculwave] Party created.`);
}


async function showInviteMenu(player: Player) {

    const settings = getPlayerSettings(player);

    // Auto-create party if needed
    if (!settings.groupId) {
        createParty(player);
    }

    if (!settings.groupId) return

    const party = parties.get(settings.groupId);

    if (!party) return

    if (party.owner !== player.name) {
        player.sendMessage("§c[Sculwave] Only the party owner can invite players.");
        return;
    }

    const modal = new ModalFormData()
        .title(formTitle("Invite Player"))
        .textField(
            "Gamertag of the player to invite",
            "Steve"
        );

    const result = await modal.show(player);

    if (result.canceled || !result.formValues) return

    const gamertag = (result.formValues[0] as string).trim();

    if (!gamertag) {
        player.sendMessage("§c[Sculwave] Please enter a gamertag.");
        return;
    }

    const target = world.getAllPlayers()
        .find(
            p => p.name.toLowerCase() === gamertag.toLowerCase()
        );

    if (!target) {
        player.sendMessage(`§c[Sculwave] ${gamertag} is not online.`);
        return;
    }

    if (target.name === player.name) {
        player.sendMessage("§c[Sculwave] You cannot invite yourself.");
        return;
    }

    if (party.members.has(target.name)) {
        player.sendMessage(`§e[Sculwave] ${target.name} is already in your party.`);
        return;
    }

    let invites = pendingInvites.get(target.name) ?? [];

    const alreadyInvited = invites.some(
        invite =>
            invite.partyId === settings.groupId
    );

    if (alreadyInvited) {
        player.sendMessage(`§e[Sculwave] ${target.name} already has an invite.`);
        return;
    }

    invites.push({ partyId: settings.groupId, owner: player.name });

    pendingInvites.set(target.name, invites);

    target.sendMessage(`§a[Sculwave] ${player.name} invited you to a party.`);

    player.sendMessage(`§a[Sculwave] Invite sent to ${target.name}.`);
}



async function showInvitesMenu(player: Player) {

    const invites = pendingInvites.get(player.name) ?? [];

    if (invites.length === 0) {
        player.sendMessage("§7No pending invites.");
        return;
    }

    const form = new ActionFormData()
        .title(formTitle("Invites"))
        .body(body([line("Pending", `§e${invites.length}`)], "Pick an invite to accept or reject it."));

    for (const invite of invites) {
        button(form, `${invite.owner}'s Party`, "primary", ICON.head);
    }

    const result = await form.show(player);

    if (result.canceled || result.selection === undefined) return

    showInviteActions(
        player,
        result.selection
    );
}

async function showInviteActions(
    player: Player,
    inviteIndex: number
) {

    const invites = pendingInvites.get(player.name) ?? [];

    const invite = invites[inviteIndex];

    if (!invite) return

    const form = new ActionFormData()
        .title(formTitle(`${invite.owner}'s Party`))
        .body(body([line("From", `§e${invite.owner}`)], "Accepting puts you on this party's voice channel."));
    button(form, "Accept Invite", "good", ICON.accept);
    button(form, "Reject Invite", "danger", ICON.reject);
    backButton(form);

    const result = await form.show(player);

    if (result.canceled || result.selection === undefined) return

    switch (result.selection) {

        case 0:
            joinPartyFromInvite(player, inviteIndex);
            break;

        case 1:
            invites.splice(inviteIndex, 1);
            pendingInvites.set(player.name, invites);
            player.sendMessage(`§cRejected ${invite.owner}'s invite.`);
            break;

        case 2:
            system.run(() =>
                showInvitesMenu(player)
            );

            break;
    }
}


function joinPartyFromInvite(
    player: Player,
    inviteIndex: number
) {

    const invites = pendingInvites.get(player.name) ?? [];

    const invite = invites[inviteIndex];
    if (!invite) return;

    const party = parties.get(invite.partyId);

    if (!party) {
        player.sendMessage("§cParty no longer exists.");
        return;
    }

    const settings = getPlayerSettings(player);

    if (settings.groupId) {
        player.sendMessage(
            "§cLeave your current party first."
        );
        return;
    }

    party.members.add(player.name);
    settings.groupId = invite.partyId;
    invites.splice(inviteIndex, 1);
    pendingInvites.set(
        player.name,
        invites
    );

    player.sendMessage(`§aJoined ${invite.owner}'s Party`);
}


async function showManageMembersMenu(player: Player) {

    const settings = getPlayerSettings(player);

    if (!settings.groupId) {
        player.sendMessage("§c[Sculwave] You are not in a party.");
        return;
    }
    const party = parties.get(settings.groupId);
    if (!party) return
    if (party.owner !== player.name) {
        player.sendMessage("§c[Sculwave] Only the owner can manage members.");
        return;
    }

    const members =
        [...party.members]
            .filter(
                member =>
                    member !== player.name
            );

    const form = new ActionFormData()
        .title(formTitle("Manage Members"))
        .body(body([line("Members", `§e${members.length}`)], "Pick a member to kick or hand the party to."));

    for (const member of members) {
        button(form, member, "primary", ICON.head);
    }

    backButton(form);

    const result = await form.show(player);

    if (result.canceled || result.selection === undefined) return

    if (result.selection >= members.length) {
        showpartiesMenu(player);
        return;
    }

    const selectedMember = members[result.selection];
    if (selectedMember == null || selectedMember == undefined) return

    showMemberActions(player, selectedMember);
}


async function showMemberActions(
    owner: Player,
    memberName: string
) {

    const form =
        new ActionFormData()
            .title(formTitle(memberName))
            .body(body([line("Player", `§f${memberName}`)]));
    button(form, "Kick Player", "danger", ICON.leave);
    button(form, "Transfer Ownership", "warn", ICON.transfer);
    backButton(form, "Cancel");

    const result = await form.show(owner);

    if (result.canceled || result.selection === undefined) return

    const settings = getPlayerSettings(owner);

    const party = parties.get(settings.groupId!);

    if (!party) return

    switch (result.selection) {

        case 0:

            party.members.delete(memberName);
            const memberSettings = playerSettings.get(memberName);
            if (memberSettings) { memberSettings.groupId = null; }
            owner.sendMessage(`§cRemoved ${memberName} from the party.`);
            system.run(() => showManageMembersMenu(owner));
            break;

        case 1:
            party.owner = memberName;
            owner.sendMessage(`§aOwnership transferred to ${memberName}.`);
            system.run(() => showpartiesMenu(owner));
            break;
    }

    system.run(() =>
        showManageMembersMenu(owner)
    );
}






function isVoiceBanned(playerName: string): boolean {
    return world.getDynamicProperty(
        `voiceban_${playerName.toLowerCase()}`
    ) === true;
}

function setVoiceBan(playerName: string, banned: boolean) {
    world.setDynamicProperty(
        `voiceban_${playerName.toLowerCase()}`,
        banned
    );
}



/** Voice on this server. When off, players stay in the network but get no voice session here. */
function isVoiceEnabled(): boolean {
    return world.getDynamicProperty(VOICE_ENABLED_PROPERTY) !== false;
}

function getEntryPointSettings(): { enabled: boolean; priority: number | null } {
    const enabled = world.getDynamicProperty(ENTRY_POINT_PROPERTY) === true;
    const stored = world.getDynamicProperty(ENTRY_PRIORITY_PROPERTY);
    const priority = typeof stored === "number" && Number.isInteger(stored) && stored >= 1 ? stored : 1;
    return { enabled, priority: enabled ? priority : null };
}

/** Reconnects to SculWave. `forgetIdentity` registers this server as a new one (used when the URL changes). */
function restartBackend(forgetIdentity: boolean): void {
    backendConnection?.disconnect();
    backendConnection = undefined;
    serverRoomCode = "";
    lastHeartbeatAt = 0;
    if (forgetIdentity) {
        instanceId = "";
        backendId = "";
    }
    void initializeBackend();
}

async function initializeBackend(): Promise<void> {
    if (initializationInProgress) return;

    const activationKey =
        ((world.getDynamicProperty(ACTIVATION_KEY_PROPERTY) as string | undefined)
            ?? BackendConfig.activationKey).trim();

    if (!activationKey) {
        console.warn(
            `[Sculwave] No activation key configured. Use /scriptevent sculwave:activation <key>.`
        );
        return;
    }

    initializationInProgress = true;

    try {
        backendConnection?.disconnect();

        backendConnection = new BackendConnection(
            getServerUrl(),
            activationKey,
            backendId,
            instanceId,
            (world.getDynamicProperty(SERVER_NAME_PROPERTY) as string | undefined)
            ?? BackendConfig.serverName,
            versionInfo.version,
            MINECRAFT_VERSION,
            (state) => {
                backendId = state.backendId;
                instanceId = state.instanceId;
                heartbeatIntervalMs = state.heartbeatInterval;

                world.setDynamicProperty(BACKEND_ID_PROPERTY, backendId);
                world.setDynamicProperty(INSTANCE_ID_PROPERTY, instanceId);
            },
            (roomCode) => {

                serverRoomCode = roomCode;

                if (!roomCode) return;

                world.sendMessage(`§a[Sculwave] Proximity Voice activated!`);
                world.sendMessage(`§7Enter Code: §e§l${roomCode}`);
                console.info(`[Sculwave] Room Code: ${roomCode}`);
            },
            handleVoiceState, resetVoiceStates,
            handleVerifyRequest
        );

        const entry = getEntryPointSettings();
        backendConnection.setEntryPoint(entry.enabled, entry.priority);

        const activated = await backendConnection.activate();
        if (!activated) {
            scheduleActivationRetry();
            return;
        }

        heartbeatIntervalMs = backendConnection.heartbeatInterval;
        await backendConnection.connect();
    } finally {
        initializationInProgress = false;
    }
}

function scheduleActivationRetry(): void {
    if (activationRetryScheduled) return;

    activationRetryScheduled = true;
    system.runTimeout(() => {
        activationRetryScheduled = false;
        void initializeBackend();
    }, 200);
}

function getPlayerData(): BackendPlayerPayload[] {
    const playerData: BackendPlayerPayload[] = [];

    for (const player of world.getAllPlayers()) {
        if (isVoiceBanned(player.name) || isTransportPlayer(player.name)) continue;

        const pos = player.location;
        const settings = getPlayerSettings(player);

        playerData.push({
            gamertag: player.name,
            x: Math.round(pos.x),
            y: Math.round(pos.y),
            z: Math.round(pos.z),
            dimension: normalizeDimension(player.dimension.id),
            groupId: settings.groupId,
            groupPrivate: isPrivateCall(settings),
            isMuted: settings.isMuted,
            platform: BEDROCK_PLATFORM,
            device: "unknown",
        });

        updateNameTag(player);


    }

    return playerData;
}

function normalizeDimension(dimension: string): string {
    switch (dimension) {
        case "minecraft:nether":
            return "nether";
        case "minecraft:the_end":
            return "the_end";
        case "minecraft:overworld":
        default:
            return "overworld";
    }
}

function sendHeartbeatIfDue(): void {
    if (!backendConnection?.isAuthenticated) return;

    const now = Date.now();
    if (now - lastHeartbeatAt < heartbeatIntervalMs) return;

    lastHeartbeatAt = now;
    backendConnection.sendHeartbeat(getPlayerData(), isVoiceEnabled());
}


function getPlayerSettings(player: Player): PlayerSettings {
    let settings = playerSettings.get(player.name);
    if (!settings) {
        settings = {
            isMuted: false,
            groupId: null
        };

        playerSettings.set(player.name, settings);
    }


    return settings;
}



async function showpartiesMenu(player: Player) {
    const settings = getPlayerSettings(player);

    const inviteCount = pendingInvites.get(player.name)?.length ?? 0;

    let currentPartyDisplay = "§7Public Proximity";
    let privateCall = false;

    if (settings.groupId) {
        const party = parties.get(settings.groupId);

        if (party) {
            currentPartyDisplay =
                `§b${party.owner}'s Party`;
            privateCall = party.private;
        }
    }

    const form = new ActionFormData()
        .title(formTitle("Parties"))
        .body(
            body(
                settings.groupId
                    ? [line("Channel", currentPartyDisplay), line("Private call", privateCall ? "§aOn" : "§7Off")]
                    : [line("Channel", currentPartyDisplay)],
                privateCall
                    ? "Private call: only party members can hear you, and nobody outside can hear the party."
                    : "Party members can hear each other across the entire world."
            )
        );
    button(form, "Invite Player", "warn", ICON.invite);
    button(form, `Invites (${inviteCount})`, "primary", ICON.invites);
    button(form, "View Members", "primary", ICON.party);
    button(form, "Leave Party", "danger", ICON.leave);
    button(form, `Private Call: ${privateCall ? "On" : "Off"}`, privateCall ? "good" : "warn", ICON.accept);
    backButton(form);

    const result = await form.show(player);

    if (result.canceled) {
        return;
    }

    switch (result.selection) {

        case 0:
            system.run(() => { showInviteMenu(player) });
            break;

        case 1:
            system.run(() => {
                showInvitesMenu(player);
            });
            break;

        case 2: {

            if (!settings.groupId) {
                player.sendMessage("§c[Sculwave] You are not in a party.");
                break;
            }

            const party = parties.get(settings.groupId);

            if (!party) {
                player.sendMessage("§c[Sculwave] Party not found."
                );
                break;
            }

            if (party.owner === player.name) {
                system.run(() => showManageMembersMenu(player));
                break;
            }

            const memberForm = new ActionFormData()
                .title(formTitle("Party Members"))
                .body(
                    body([
                        line("Owner", `§e${party.owner}`),
                        line("Members", `§f${party.members.size}`),
                    ])
                );

            for (const member of party.members) {

                const isOwner = member === party.owner;

                if (isOwner) {
                    button(memberForm, `${member}  §8(owner)`, "warn", ICON.owner);
                } else {
                    button(memberForm, member, "primary", ICON.head);
                }
            }

            backButton(memberForm);

            memberForm.show(player).then(() => {
                system.run(() =>
                    showpartiesMenu(player)
                );
            });

            break;
        }

        case 3: {

            if (!settings.groupId) {
                player.sendMessage("§c[Sculwave] You are not in a party.");
                break;
            }

            const party = parties.get(settings.groupId);

            if (!party) {
                settings.groupId = null;
                break;
            }

            if (party.owner === player.name) {
                for (const m of party.members) {
                    const s = playerSettings.get(m);
                    if (s) s.groupId = null;
                }
                parties.delete(settings.groupId);
                player.sendMessage("§c[Sculwave] Party disbanded.");
            } else {
                party.members.delete(player.name);
                player.sendMessage("§c[Sculwave] Left party.");
            }

            settings.groupId = null;
            system.run(() => showpartiesMenu(player));
            break;
        }

        case 4:
            togglePrivateCall(player);
            system.run(() => showpartiesMenu(player));
            break;

        case 5:
            system.run(() => showVoiceMenu(player));
            break;
    }
}

function togglePrivateCall(player: Player): void {
    const settings = getPlayerSettings(player);

    if (!settings.groupId) {
        player.sendMessage("§c[Sculwave] Create or join a party first.");
        return;
    }

    const party = parties.get(settings.groupId);
    if (!party) return;

    if (party.owner !== player.name) {
        player.sendMessage("§c[Sculwave] Only the party owner can change the private call.");
        return;
    }

    party.private = !party.private;

    const notice = party.private
        ? "§a[Sculwave] Private call is on. Only party members can hear you, and nobody else can hear the party."
        : "§e[Sculwave] Private call is off. Nearby players can hear you again.";

    for (const member of world.getAllPlayers()) {
        if (!party.members.has(member.name)) continue;

        member.sendMessage(notice);
        updateNameTag(member);
    }
}





async function showVoiceMenu(player: Player) {
    const settings = getPlayerSettings(player);
    let groupLabel = "§7None";
    if (settings.groupId) {
        const currentGroup = parties.get(settings.groupId);
        if (currentGroup) {
            groupLabel = `§b${currentGroup.owner}`;
        }
    }
    const form = new ActionFormData()
        .title(formTitle("Voice Menu"))
        .body(
            body([
                line("Mic", settings.isMuted ? "§cMuted" : "§aActive"),
                line("Party", groupLabel),
                line("Room code", `§e${serverRoomCode || "Connecting..."}`),
            ])
        );
    if (settings.isMuted) {
        button(form, "Unmute Mic", "good", ICON.micOn);
    } else {
        button(form, "Mute Mic", "danger", ICON.micOff);
    }
    button(form, "Parties", "primary", ICON.party);
    backButton(form, "Close");

    const result = await form.show(player);
    if (result.canceled) return;

    switch (result.selection) {
        case 0:
            settings.isMuted = !settings.isMuted;
            player.sendMessage(settings.isMuted ? "§c[Sculwave] Microphone muted." : "§a[Sculwave] Microphone active.");
            system.run(() => {
                showVoiceMenu(player);
            });
            break;
        case 1:
            system.run(() => showpartiesMenu(player));
            break;
        case 2:
            // Closes safely
            break;
    }
}



system.afterEvents.scriptEventReceive.subscribe((event) => {

    if (!event.id.startsWith("sculwave:")) return;
    // Realm transport frames come from the bridge bot, which is not an admin.
    if (handleTransportScriptEvent(event)) return;
    const sender = event.sourceEntity;

    if (!(sender instanceof Player)) {
        return;
    }

    if (!sender.hasTag("admin")) {
        sender.sendMessage(
            "§c[Sculwave] You don't have permission."
        );
        return;
    }
    if (!event.id.startsWith("sculwave:")) return;

    const target = event.message.trim();

    if (transportAdminCommand(event.id, target, sender)) return;

    switch (event.id) {

        case "sculwave:voiceban":
            if (!target) return;

            setVoiceBan(target, true);

            world.sendMessage(
                `§c[Sculwave] ${target} has been banned from voice chat.`
            );
            break;

        case "sculwave:voiceunban":
            if (!target) return;

            setVoiceBan(target, false);

            world.sendMessage(
                `§a[Sculwave] ${target} has been unbanned from voice chat.`
            );
            break;

        case "sculwave:voicecheck":
            if (!target) return;

            sender.sendMessage(
                `§e[Sculwave] ${target}: ${isVoiceBanned(target) ? "BANNED" : "ALLOWED"
                }`
            );
            break;


        case "sculwave:activation": {
            const key = event.message.trim();

            if (!key) {
                sender.sendMessage("§cUsage: /scriptevent sculwave:activation <activation-key>");
                break;
            }

            world.setDynamicProperty(ACTIVATION_KEY_PROPERTY, key);
            backendConnection?.disconnect();
            backendConnection = undefined;
            serverRoomCode = "";
            instanceId = "";
            backendId = "";
            lastHeartbeatAt = 0;

            sender.sendMessage("§a[Sculwave] Activation key saved. Activating server...");
            void initializeBackend();
            break;
        }

        case "sculwave:servername": {
            const name = event.message.trim();
            if (!name) {
                sender.sendMessage("§cUsage: /scriptevent sculwave:servername <name>");
                break;
            }

            world.setDynamicProperty(SERVER_NAME_PROPERTY, name);
            sender.sendMessage(`§a[Sculwave] Server name saved as ${name}. Re-activate to apply it.`);
            break;
        }

        case "sculwave:serverurl": {
            const raw = event.message.trim();
            if (TRANSPORT_KIND === "realm") {
                sender.sendMessage("§e[Sculwave] The server address is not configurable on Realms.");
                break;
            }
            if (!raw) {
                sender.sendMessage(`§7Server URL: §f${getServerUrl()}\n§cUsage: /scriptevent sculwave:serverurl <https://your-domain>`);
                break;
            }
            const url = raw.replace(/\/+$/, "");
            if (!/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(url)) {
                sender.sendMessage("§c[Sculwave] Use a plain address like https://voice.example.com (no path).");
                break;
            }
            world.setDynamicProperty(SERVER_URL_PROPERTY, url);
            sender.sendMessage(`§a[Sculwave] Server URL set to ${url}. Reconnecting...`);
            restartBackend(true);
            break;
        }

        case "sculwave:voice": {
            if (TRANSPORT_KIND === "realm") {
                sender.sendMessage("§e[Sculwave] Voice on/off is not used on Realms.");
                break;
            }
            const arg = event.message.trim().toLowerCase();
            if (arg !== "on" && arg !== "off") {
                sender.sendMessage(`§7Voice: §f${isVoiceEnabled() ? "on" : "off"}\n§cUsage: /scriptevent sculwave:voice <on|off>`);
                break;
            }
            world.setDynamicProperty(VOICE_ENABLED_PROPERTY, arg === "on");
            lastHeartbeatAt = 0; // report the change at the next tick
            sender.sendMessage(arg === "on"
                ? "§a[Sculwave] Voice enabled on this server."
                : "§e[Sculwave] Voice disabled on this server. Players stay in the network but get no voice here.");
            break;
        }

        case "sculwave:entrypoint": {
            if (TRANSPORT_KIND === "realm") {
                sender.sendMessage("§e[Sculwave] Entry point settings are not used on Realms.");
                break;
            }
            const [mode, prio] = event.message.trim().toLowerCase().split(/\s+/);
            if (mode !== "on" && mode !== "off") {
                const current = getEntryPointSettings();
                sender.sendMessage(
                    `§7Entry point: §f${current.enabled ? `on (priority ${current.priority})` : "off"}\n` +
                    "§cUsage: /scriptevent sculwave:entrypoint <on [priority]|off>");
                break;
            }
            if (mode === "on") {
                const priority = prio === undefined ? 1 : Number(prio);
                if (!Number.isInteger(priority) || priority < 1 || priority > 99) {
                    sender.sendMessage("§c[Sculwave] Priority must be a whole number from 1 (preferred) to 99.");
                    break;
                }
                world.setDynamicProperty(ENTRY_POINT_PROPERTY, true);
                world.setDynamicProperty(ENTRY_PRIORITY_PROPERTY, priority);
                sender.sendMessage(`§a[Sculwave] Entry point on, priority ${priority}. Re-registering...`);
            } else {
                world.setDynamicProperty(ENTRY_POINT_PROPERTY, false);
                sender.sendMessage("§a[Sculwave] Entry point off. Re-registering...");
            }
            restartBackend(false);
            break;
        }

        case "sculwave:status": {
            sender.sendMessage(
                `§6=== Sculwave ===\n` +
                `§7Instance: §f${instanceId || "Not Activated"}\n` +
                `§7Backend: §f${backendId || "Not Activated"}\n` +
                `§7Room: §f${serverRoomCode || "Not Registered"}\n` +
                `§7Connected: §f${backendConnection?.isAuthenticated ? "Yes" : "No"}\n` +
                (TRANSPORT_KIND === "realm"
                    ? ""
                    : `§7Voice: §f${isVoiceEnabled() ? "on" : "off"}\n` +
                      `§7Entry point: §f${getEntryPointSettings().enabled ? `on (priority ${getEntryPointSettings().priority})` : "off"}\n` +
                      `§7Server URL: §f${getServerUrl()}\n`) +
                `§7Transport: §f${TRANSPORT_KIND} - ${describeTransport()}`
            );
            break;
        }


    }
});



world.afterEvents.playerSpawn.subscribe((event) => {
    ensureMic(event.player);   // runs on join and on respawn
});

system.runInterval(() => {
    for (const player of world.getAllPlayers()) ensureMic(player);
}, 100);




world.beforeEvents.itemUse.subscribe((event) => {
    const player = event.source as Player;

    if (isVoiceBanned(player.name)) {
        player.sendMessage("§cYou are banned from voice chat.");
        event.cancel = true;
        return;
    }

    if (event.itemStack.typeId !== MENU_ITEM_ID) return;

    event.cancel = true;
    system.run(() => showVoiceMenu(player));
});



world.afterEvents.worldLoad.subscribe(() => {
    console.warn(`[Sculwave] Server initialized. Starting sculwave activation...`);

    instanceId =
        (world.getDynamicProperty(INSTANCE_ID_PROPERTY) as string | undefined)
        ?? "";

    backendId =
        (world.getDynamicProperty(BACKEND_ID_PROPERTY) as string | undefined)
        ?? "";

    system.run(() => void initializeBackend());
})


system.runInterval(() => {
    sendHeartbeatIfDue();
}, 20);



world.afterEvents.playerSpawn.subscribe((event) => {
    const player = event.player;

    if (isTransportPlayer(player.name)) {
        onTransportPlayerSpawn(player);
        return; // the bridge bot is not a voice user
    }

    if (isVoiceBanned(player.name)) {
        return; // don't send room code
    }

    if (event.initialSpawn && serverRoomCode !== "") {
        player.sendMessage(`§a[Sculwave] Proximity Voice is active!`);
        player.sendMessage(`§7Open Web App: §fhttps://sculwave.com`);
        player.sendMessage(`§7Your Code is: §e§l${serverRoomCode}`);
    }
});

world.afterEvents.playerLeave.subscribe((event) => {
    const name = event.playerName;
    onTransportPlayerLeave(name);
    playerSettings.delete(name);
    pendingInvites.delete(name);
    voiceStates.delete(name.toLowerCase());
    pendingVerify.delete(name.toLowerCase());

    for (const [partyId, party] of parties.entries()) {
        if (party.owner === name) {
            for (const m of party.members) {
                const s = playerSettings.get(m);
                if (s) s.groupId = null;
            }
            parties.delete(partyId);
        } else {
            party.members.delete(name);
        }
    }

    for (const [target, invites] of pendingInvites.entries()) {
        pendingInvites.set(target, invites.filter(i => parties.has(i.partyId)));
    }
});

