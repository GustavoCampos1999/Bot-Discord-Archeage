const {
    Client,
    GatewayIntentBits,
    Partials,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle
} = require('discord.js');
const {
    joinVoiceChannel,
    entersState,
    VoiceConnectionStatus,
    createAudioPlayer,
    createAudioResource,
    AudioPlayerStatus,
    StreamType,
    NoSubscriberBehavior
} = require('@discordjs/voice');
const fs = require('fs');
const path = require('path');
const express = require('express');
require('dotenv').config();

// ===== SERVIDOR WEB (RENDER + UPTIMEROBOT) =====
const app = express();
app.get('/', (req, res) => res.send('Bot do Trolleibre está online!'));
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Servidor web rodando na porta ${PORT}`));

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.GuildVoiceStates
    ],
    partials: [Partials.Channel]
});

// ===== CONSTANTES =====
const DATA_FILE = path.join(__dirname, 'data.json');
const CHECK_INTERVAL_MS = 30 * 1000;
const BRT_OFFSET_MS = -3 * 60 * 60 * 1000; // Horário de Brasília (UTC-3)

const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const EPHEMERAL_AUTO_DELETE_MS = 14 * 60 * 1000 + 30 * 1000; // 14m30s (dentro do limite de 15min do token do Discord)

const JSONBIN_KEY = process.env.JSONBIN_KEY || '';
const JSONBIN_BIN_ID = process.env.JSONBIN_BIN_ID || '';
const USE_JSONBIN = JSONBIN_KEY !== '' && JSONBIN_BIN_ID !== '';

// ===== ÁUDIO AO CONECTAR NO CHAT DE VOZ =====
const VOICE_TARGET_USER_ID = '372538969805553664';
const VOICE_COOLDOWN_MS = 30 * 60 * 1000;
const AUDIO_DIR = __dirname;
const voiceBusyGuilds = new Set();
let lastPlayedAudioFile = null;
let lastVoiceTriggerAt = 0;

function getAudioFiles() {
    try {
        return fs
            .readdirSync(AUDIO_DIR)
            .filter(file => /\.(ogg|mp3)$/i.test(file))
            .map(file => path.join(AUDIO_DIR, file))
            .filter(fullPath => {
                try {
                    return fs.statSync(fullPath).isFile();
                } catch (e) {
                    return false;
                }
            });
    } catch (err) {
        console.error('Erro ao listar arquivos de áudio:', err.message);
        return [];
    }
}

function pickRandomAudioFile(files) {
    if (!files || files.length === 0) return null;
    const pool = files.length > 1 && lastPlayedAudioFile
        ? files.filter(f => f !== lastPlayedAudioFile)
        : files;
    const chosen = pool[Math.floor(Math.random() * pool.length)];
    lastPlayedAudioFile = chosen;
    return chosen;
}

function isOggOpusFile(filePath) {
    if (path.extname(filePath).toLowerCase() !== '.ogg') return false;
    let fd = null;
    try {
        fd = fs.openSync(filePath, 'r');
        const header = Buffer.alloc(64);
        const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
        const slice = header.subarray(0, bytesRead);
        return slice.subarray(0, 4).toString('ascii') === 'OggS' && slice.includes(Buffer.from('OpusHead'));
    } catch (e) {
        return false;
    } finally {
        if (fd !== null) {
            try { fs.closeSync(fd); } catch (e) {}
        }
    }
}

function createLocalAudioResource(filePath) {
    if (isOggOpusFile(filePath)) {
        return createAudioResource(fs.createReadStream(filePath), {
            inputType: StreamType.OggOpus
        });
    }
    return createAudioResource(filePath, {
        inputType: StreamType.Arbitrary
    });
}

async function handleVoiceTargetJoin(oldState, newState) {
    if (newState.id !== VOICE_TARGET_USER_ID) return;

    // Só dispara quando o usuário NÃO estava em nenhuma sala de voz e conectou agora (ignora troca de sala e canal AFK)
    if (oldState.channelId || !newState.channelId) return;
    if (newState.guild.afkChannelId && newState.channelId === newState.guild.afkChannelId) return;

    const channel = newState.channel;
    if (!channel || !channel.joinable) return;

    if (Date.now() - lastVoiceTriggerAt < VOICE_COOLDOWN_MS) return;

    const audioFiles = getAudioFiles();
    if (audioFiles.length === 0) return;

    const guildId = channel.guild.id;
    if (voiceBusyGuilds.has(guildId)) return;
    voiceBusyGuilds.add(guildId);

    let connection = null;
    let player = null;
    try {
        await new Promise(resolve => setTimeout(resolve, 1000));
        const freshChannel = newState.guild.channels.cache.get(channel.id);
        if (!freshChannel || !freshChannel.members.has(VOICE_TARGET_USER_ID)) return;

        const audioFile = pickRandomAudioFile(audioFiles);
        if (!audioFile) return;

        connection = joinVoiceChannel({
            channelId: channel.id,
            guildId,
            adapterCreator: channel.guild.voiceAdapterCreator,
            selfDeaf: true,
            selfMute: false
        });
        connection.on('error', err => console.error('Erro na conexão de voz:', err.message));

        await entersState(connection, VoiceConnectionStatus.Ready, 15_000);
        await new Promise(resolve => setTimeout(resolve, 300));

        player = createAudioPlayer({
            behaviors: { noSubscriber: NoSubscriberBehavior.Stop }
        });
        player.on('error', err => console.error('Erro no player de áudio:', err.message));

        const resource = createLocalAudioResource(audioFile);
        connection.subscribe(player);
        player.play(resource);

        await entersState(player, AudioPlayerStatus.Playing, 10_000);
        lastVoiceTriggerAt = Date.now();
        await entersState(player, AudioPlayerStatus.Idle, 60_000);
    } catch (err) {
        console.error(`Erro ao tocar áudio para ${VOICE_TARGET_USER_ID}:`, err.message);
    } finally {
        if (player) {
            try { player.stop(true); } catch (e) {}
        }
        if (connection && connection.state.status !== VoiceConnectionStatus.Destroyed) {
            try { connection.destroy(); } catch (e) {}
        }
        voiceBusyGuilds.delete(guildId);
    }
}

// ===== ESTADO PADRÃO =====
const DEFAULT_STATE = {
    panelChannelId: null,
    panelMessageId: null,
    lastAlertMessageId: null,

    // 1. Freedich Gold Trader (2h ON / 2h OFF ou MIA)
    freedich: {
        status: 'MIA',        // 'ON' | 'OFF' | 'MIA'
        nextChangeTime: null, // Timestamp em ms da próxima mudança
        lastActionTime: null  // Timestamp em ms do último evento ON/OFF
    },

    // 2. Costume & Undergarment individual (chave = Discord User ID)
    wardrobe: {}
};

let state = JSON.parse(JSON.stringify(DEFAULT_STATE));
let isUpdatingPanel = false;
let pendingForceResend = false;
let saveQueue = Promise.resolve();

function mergeState(saved) {
    if (!saved || typeof saved !== 'object') return;

    const savedFreedich = saved.freedich && typeof saved.freedich === 'object' ? saved.freedich : {};
    const validStatus = ['ON', 'OFF', 'MIA'].includes(savedFreedich.status) ? savedFreedich.status : 'MIA';
    const nextChangeTime = typeof savedFreedich.nextChangeTime === 'number' ? savedFreedich.nextChangeTime : null;
    const lastActionTime = typeof savedFreedich.lastActionTime === 'number'
        ? savedFreedich.lastActionTime
        : (nextChangeTime ? nextChangeTime - TWO_HOURS_MS : null);

    const savedWardrobe = (saved.wardrobe && typeof saved.wardrobe === 'object') ? saved.wardrobe : {};

    state = {
        panelChannelId: saved.panelChannelId || null,
        panelMessageId: saved.panelMessageId || null,
        lastAlertMessageId: saved.lastAlertMessageId || null,
        freedich: {
            status: validStatus,
            nextChangeTime,
            lastActionTime
        },
        wardrobe: savedWardrobe
    };
}

// ===== PERSISTÊNCIA (JSONBin.io + data.json) =====
async function loadData() {
    if (USE_JSONBIN) {
        try {
            const res = await fetch(`https://api.jsonbin.io/v3/b/${JSONBIN_BIN_ID}/latest`, {
                headers: { 'X-Master-Key': JSONBIN_KEY }
            });
            if (res.ok) {
                const json = await res.json();
                const saved = json.record;
                if (saved && Object.keys(saved).length > 0) {
                    mergeState(saved);
                    console.log('Estado carregado do JSONBin.io');
                    return;
                }
            }
        } catch (err) {
            console.error('Erro ao carregar do JSONBin, tentando arquivo local:', err.message);
        }
    }

    if (fs.existsSync(DATA_FILE)) {
        try {
            const saved = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
            mergeState(saved);
            console.log('Estado carregado do arquivo local');
        } catch (err) {
            console.error('Erro ao ler data.json:', err.message);
        }
    } else {
        await saveData();
    }
}

function saveData() {
    const snapshot = JSON.stringify(state, null, 2);
    saveQueue = saveQueue.then(async () => {
        try {
            fs.writeFileSync(DATA_FILE, snapshot);
        } catch (e) {
            console.error('Erro ao salvar data.json:', e.message);
        }

        if (USE_JSONBIN) {
            try {
                await fetch(`https://api.jsonbin.io/v3/b/${JSONBIN_BIN_ID}`, {
                    method: 'PUT',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-Master-Key': JSONBIN_KEY
                    },
                    body: snapshot
                });
            } catch (err) {
                console.error('Erro ao salvar no JSONBin:', err.message);
            }
        }
    });
    return saveQueue;
}

// ===== UTILITÁRIOS DE TEMPO E FORMATAÇÃO =====
function formatDuration(ms) {
    if (ms <= 0) return '0m';
    const totalMinutes = Math.floor(ms / (60 * 1000));
    const days = Math.floor(totalMinutes / (24 * 60));
    const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
    const minutes = totalMinutes % 60;

    const parts = [];
    if (days > 0) parts.push(`${days}d`);
    if (hours > 0 || days > 0) parts.push(`${hours}h`);
    parts.push(`${minutes}m`);
    return parts.join(' ');
}

/**
 * Converte string HH:MM (ex: "08:30", "8:30", "08h30", "0830") para timestamp ms no horário de Brasília (UTC-3).
 */
function parseBrasiliaTimeToday(input) {
    if (!input) return null;
    const clean = input.trim();
    if (!clean) return null;

    let hour, minute;
    const sepMatch = clean.match(/^(\d{1,2})\s*[:hH]\s*(\d{2})$/);
    if (sepMatch) {
        hour = parseInt(sepMatch[1], 10);
        minute = parseInt(sepMatch[2], 10);
    } else {
        const digitsMatch = clean.match(/^(\d{3,4})$/);
        if (!digitsMatch) return null;
        const padded = digitsMatch[1].padStart(4, '0');
        hour = parseInt(padded.slice(0, 2), 10);
        minute = parseInt(padded.slice(2, 4), 10);
    }

    if (isNaN(hour) || isNaN(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
        return null;
    }

    const nowMs = Date.now();
    const nowBrt = new Date(nowMs + BRT_OFFSET_MS);
    const year = nowBrt.getUTCFullYear();
    const month = nowBrt.getUTCMonth();
    const day = nowBrt.getUTCDate();

    let eventTs = Date.UTC(year, month, day, hour, minute, 0, 0) - BRT_OFFSET_MS;
    if (eventTs > nowMs + 2 * 60 * 1000) {
        eventTs -= 24 * 60 * 60 * 1000;
    }

    return eventTs;
}

/**
 * Faz o parse da duração no formato (dias)(horas)(minutos).
 * Aceita: "(3)(0)(0)", "(2)(14)(30)", "2 14 30", "2d 14h 30m", "3", etc.
 */
function parseDHM(input) {
    if (!input || !input.trim()) return null;
    const text = input.trim().toLowerCase();

    let days = 0;
    let hours = 0;
    let minutes = 0;

    if (/[dhm]/.test(text)) {
        const dMatch = text.match(/(\d+)\s*d/);
        const hMatch = text.match(/(\d+)\s*h/);
        const mMatch = text.match(/(\d+)\s*m/);
        if (!dMatch && !hMatch && !mMatch) return null;
        days = dMatch ? parseInt(dMatch[1], 10) : 0;
        hours = hMatch ? parseInt(hMatch[1], 10) : 0;
        minutes = mMatch ? parseInt(mMatch[1], 10) : 0;
    } else {
        const nums = text.match(/\d+/g);
        if (!nums || nums.length === 0 || nums.length > 3) return null;
        if (nums.length === 1) {
            days = parseInt(nums[0], 10);
        } else if (nums.length === 2) {
            days = parseInt(nums[0], 10);
            hours = parseInt(nums[1], 10);
        } else {
            days = parseInt(nums[0], 10);
            hours = parseInt(nums[1], 10);
            minutes = parseInt(nums[2], 10);
        }
    }

    const totalMs = ((days * 24 + hours) * 60 + minutes) * 60 * 1000;
    if (isNaN(totalMs) || totalMs <= 0) return null;
    return totalMs;
}

async function sendDMByUserId(userId, payload) {
    if (!userId) return false;
    try {
        const user = await client.users.fetch(userId).catch(() => null);
        if (!user) return false;
        await user.send(typeof payload === 'string' ? { content: payload } : payload);
        return true;
    } catch (err) {
        return false;
    }
}

async function replyEphemeral(interaction, payload) {
    const data = typeof payload === 'string' ? { content: payload, ephemeral: true } : { ...payload, ephemeral: true };
    const res = await interaction.reply(data);
    setTimeout(() => {
        interaction.deleteReply().catch(() => null);
    }, EPHEMERAL_AUTO_DELETE_MS);
    return res;
}

// ===== MOTOR DE CICLO DO FREEDICH =====
function advanceFreedichCycle(now = Date.now()) {
    const f = state.freedich;
    if (f.status === 'MIA' || !f.nextChangeTime) return [];

    const events = [];
    while (now >= f.nextChangeTime) {
        const changeTs = f.nextChangeTime;
        f.status = f.status === 'ON' ? 'OFF' : 'ON';
        f.lastActionTime = changeTs;
        f.nextChangeTime = changeTs + TWO_HOURS_MS;
        events.push({
            status: f.status,
            changedAt: changeTs,
            nextAt: f.nextChangeTime
        });
    }
    return events;
}

// ===== PAINEL PRINCIPAL (APENAS FREEDICH GOLD TRADER + BOTÃO COSTUME/UNDER) =====
function buildFreedichEmbed() {
    const f = state.freedich;
    const embed = new EmbedBuilder().setTitle('🪙 Freedich — Gold Trader');

    if (f.status === 'MIA' || !f.nextChangeTime) {
        embed
            .setColor('#95a5a6')
            .setDescription(
                `# Status: ❓\n` +
                `### MIA\n\n` +
                `Clique em **➕ Adicionar Timer** abaixo e informe a hora em que o Gold Trader **entrou** ou **saiu** da ilha.`
            );
        return embed;
    }

    const nextTs = f.nextChangeTime;
    const followingTs = nextTs + TWO_HOURS_MS;
    const lastActionMs = f.lastActionTime || (nextTs - TWO_HOURS_MS);

    const lastDiscordTs = Math.floor(lastActionMs / 1000);
    const nextDiscordTs = Math.floor(nextTs / 1000);
    const followingDiscordTs = Math.floor(followingTs / 1000);

    if (f.status === 'OFF') {
        embed
            .setColor('#e74c3c')
            .setDescription(
                `# Status: 🔴\n` +
                `### OFF\n` +
                `🕒 Último registro: Saiu às <t:${lastDiscordTs}:T>\n\n\n` +
                `### 🪙 Gold trader vai voltar a ilha <t:${nextDiscordTs}:R> — às <t:${nextDiscordTs}:t>\n` +
                `⛵ E saíra novamente <t:${followingDiscordTs}:R> — às <t:${followingDiscordTs}:t>`
            );
    } else {
        embed
            .setColor('#2ecc71')
            .setDescription(
                `# Status: 🟢\n` +
                `### ON\n` +
                `🕒 Último registro: Entrou às <t:${lastDiscordTs}:T>\n\n\n` +
                `### ⛵ Gold trader vai sair da ilha <t:${nextDiscordTs}:R> — às <t:${nextDiscordTs}:t>\n` +
                `🪙 E voltará novamente <t:${followingDiscordTs}:R> — às <t:${followingDiscordTs}:t>`
            );
    }

    return embed;
}

function buildPanelPayload() {
    const isMia = state.freedich.status === 'MIA' || !state.freedich.nextChangeTime;

    const rowMain = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('freedich_mia')
            .setLabel('❓ MIA')
            .setStyle(ButtonStyle.Danger)
            .setDisabled(isMia),
        new ButtonBuilder()
            .setCustomId('freedich_add_timer')
            .setLabel('➕ Adicionar Timer')
            .setStyle(ButtonStyle.Success)
            .setDisabled(!isMia),
        new ButtonBuilder()
            .setCustomId('wardrobe_menu')
            .setLabel('👘 Costume / Undergarment')
            .setStyle(ButtonStyle.Primary)
    );

    return {
        embeds: [buildFreedichEmbed()],
        components: [rowMain]
    };
}

// ===== COSTUME & UNDERGARMENT (EPHEMERAL + DM) =====
function buildWardrobeWashButtons() {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('wardrobe_wash_both')
            .setLabel('🧼 Lavei Costume e Undergarment (30d)')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId('wardrobe_wash_costume')
            .setLabel('👘 Lavei Apenas Costume (30d)')
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId('wardrobe_wash_under')
            .setLabel('🩲 Lavei Apenas Undergarment (30d)')
            .setStyle(ButtonStyle.Secondary)
    );
}

function buildWardrobeMenuPayload(userId, notice = '') {
    const data = state.wardrobe[userId];
    const now = Date.now();
    let statusText = 'Você ainda não cadastrou nenhum timer de **Costume** ou **Undergarment**.';

    if (data && (data.costumeFinishTime || data.undergarmentFinishTime)) {
        const lines = [];
        if (data.costumeFinishTime) {
            const cTs = Math.floor(data.costumeFinishTime / 1000);
            lines.push(
                now >= data.costumeFinishTime
                    ? `👘 **Costume:** ⚠️ Expirado! (<t:${cTs}:R>)`
                    : `👘 **Costume:** falta **${formatDuration(data.costumeFinishTime - now)}** — expira em <t:${cTs}:f> (<t:${cTs}:R>)`
            );
        } else {
            lines.push('👘 **Costume:** *não cadastrado*');
        }

        if (data.undergarmentFinishTime) {
            const uTs = Math.floor(data.undergarmentFinishTime / 1000);
            lines.push(
                now >= data.undergarmentFinishTime
                    ? `🩲 **Undergarment:** ⚠️ Expirado! (<t:${uTs}:R>)`
                    : `🩲 **Undergarment:** falta **${formatDuration(data.undergarmentFinishTime - now)}** — expira em <t:${uTs}:f> (<t:${uTs}:R>)`
            );
        } else {
            lines.push('🩲 **Undergarment:** *não cadastrado*');
        }

        statusText = lines.join('\n');
    }

    const rowActions = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('wardrobe_open_modal')
            .setLabel('⏱️ Definir Tempo (Costume / Under)')
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId('wardrobe_clear_mine')
            .setLabel('🗑️ Desativar Meus Alertas')
            .setStyle(ButtonStyle.Danger)
            .setDisabled(!data || (!data.costumeFinishTime && !data.undergarmentFinishTime))
    );

    const header = notice ? `${notice}\n\n` : '';
    return {
        content:
            `${header}**👘 Costume & Undergarment (Aviso no PV — 30 Dias)**\n` +
            `Quando expirar, o bot avisa no seu **PV** com os botões de lavar (renova por **30 dias**).\n\n` +
            `${statusText}`,
        components: [rowActions],
        ephemeral: true
    };
}

// ===== GESTÃO DE MENSAGENS DO CANAL (ZERO SPAM + PAINEL SEMPRE POR ÚLTIMO) =====
async function deleteLastAlertMessage(channel) {
    if (!state.lastAlertMessageId || !channel) return;
    try {
        const alertMsg = await channel.messages.fetch(state.lastAlertMessageId).catch(() => null);
        if (alertMsg) await alertMsg.delete().catch(() => null);
    } catch (e) {}
    state.lastAlertMessageId = null;
}

async function sendNewPanel(channel) {
    const sentMessage = await channel.send(buildPanelPayload());

    if (state.panelMessageId && state.panelChannelId === channel.id && state.panelMessageId !== sentMessage.id) {
        try {
            const oldMsg = await channel.messages.fetch(state.panelMessageId).catch(() => null);
            if (oldMsg) await oldMsg.delete().catch(() => null);
        } catch (e) {}
    }

    // Remove quaisquer mensagens antigas do próprio bot que não sejam o painel novo ou o alerta ativo
    try {
        const recent = await channel.messages.fetch({ limit: 15 }).catch(() => null);
        if (recent) {
            for (const msg of recent.values()) {
                if (
                    msg.author.id === client.user.id &&
                    msg.id !== sentMessage.id &&
                    msg.id !== state.lastAlertMessageId &&
                    msg.attachments.size === 0
                ) {
                    await msg.delete().catch(() => null);
                }
            }
        }
    } catch (e) {}

    state.panelChannelId = sentMessage.channel.id;
    state.panelMessageId = sentMessage.id;
    await saveData();
}

async function updatePanel(forceResend = false) {
    if (!state.panelChannelId) return;

    if (isUpdatingPanel) {
        if (forceResend) pendingForceResend = true;
        return;
    }

    isUpdatingPanel = true;
    try {
        const channel = await client.channels.fetch(state.panelChannelId).catch(() => null);
        if (!channel) return;

        let shouldResend = forceResend || pendingForceResend;
        pendingForceResend = false;

        if (!shouldResend) {
            const lastMessages = await channel.messages.fetch({ limit: 1 }).catch(() => null);
            const lastMsg = lastMessages ? lastMessages.first() : null;
            if (lastMsg && lastMsg.id !== state.panelMessageId) {
                shouldResend = true;
            }
        }

        if (shouldResend) {
            await sendNewPanel(channel);
            return;
        }

        const message = state.panelMessageId
            ? await channel.messages.fetch(state.panelMessageId).catch(() => null)
            : null;

        if (!message) {
            await sendNewPanel(channel);
            return;
        }

        await message.edit(buildPanelPayload());
    } catch (error) {
        console.error('Erro ao atualizar o painel:', error.message);
    } finally {
        isUpdatingPanel = false;
        if (pendingForceResend) {
            pendingForceResend = false;
            updatePanel(true);
        }
    }
}

// ===== LOOP DE VERIFICAÇÃO DOS TIMERS =====
async function runChecks() {
    const now = Date.now();
    let changed = false;
    let shouldResendPanel = false;

    // 1. Freedich Gold Trader (2h ON / 2h OFF)
    const freedichEvents = advanceFreedichCycle(now);
    if (freedichEvents.length > 0) {
        changed = true;
        if (state.panelChannelId) {
            const channel = await client.channels.fetch(state.panelChannelId).catch(() => null);
            if (channel) {
                await deleteLastAlertMessage(channel);

                const latestEvent = freedichEvents[freedichEvents.length - 1];
                const changedUnix = Math.floor(latestEvent.changedAt / 1000);
                const nextUnix = Math.floor(latestEvent.nextAt / 1000);

                let alertText = '';
                if (latestEvent.status === 'ON') {
                    alertText =
                        `🪙 **FREEDICH GOLD TRADER ON!**\n` +
                        `O Gold Trader **ENTROU** na ilha às <t:${changedUnix}:T>!\n` +
                        `Ele fica ativo por 2h e sai às <t:${nextUnix}:t> (<t:${nextUnix}:R>).`;
                } else {
                    alertText =
                        `⛵ **FREEDICH GOLD TRADER OFF!**\n` +
                        `O Gold Trader **SAIU** da ilha às <t:${changedUnix}:T>!\n` +
                        `Ele fica fora por 2h e volta às <t:${nextUnix}:t> (<t:${nextUnix}:R>).`;
                }

                const sentAlert = await channel.send(alertText).catch(() => null);
                if (sentAlert) {
                    state.lastAlertMessageId = sentAlert.id;
                }
                shouldResendPanel = true;
            }
        }
    }

    // 2. Costume & Undergarment individual (aviso no PV com os 3 botões de lavar)
    for (const [userId, data] of Object.entries(state.wardrobe)) {
        const costumeExpired = Boolean(data.costumeFinishTime && now >= data.costumeFinishTime && !data.costumeNotified);
        const underExpired = Boolean(data.undergarmentFinishTime && now >= data.undergarmentFinishTime && !data.undergarmentNotified);

        if (!costumeExpired && !underExpired) continue;

        if (costumeExpired) data.costumeNotified = true;
        if (underExpired) data.undergarmentNotified = true;
        changed = true;

        const expiredTitles = [];
        if (costumeExpired) expiredTitles.push('👘 **Costume**');
        if (underExpired) expiredTitles.push('🩲 **Undergarment**');

        const statusLines = [];
        if (data.costumeFinishTime) {
            const cTs = Math.floor(data.costumeFinishTime / 1000);
            statusLines.push(now >= data.costumeFinishTime ? '• **Costume:** ⚠️ Expirado!' : `• **Costume:** expira <t:${cTs}:R> (<t:${cTs}:f>)`);
        }
        if (data.undergarmentFinishTime) {
            const uTs = Math.floor(data.undergarmentFinishTime / 1000);
            statusLines.push(now >= data.undergarmentFinishTime ? '• **Undergarment:** ⚠️ Expirado!' : `• **Undergarment:** expira <t:${uTs}:R> (<t:${uTs}:f>)`);
        }

        await sendDMByUserId(userId, {
            content:
                `⏰ **Alerta de Expiração!**\n` +
                `Seu ${expiredTitles.join(' e ')} expirou!\n\n` +
                `${statusLines.join('\n')}\n\n` +
                `Quando lavar, clique na opção correspondente abaixo para renovar o timer por **30 dias**:`,
            components: [buildWardrobeWashButtons()]
        });
    }

    if (changed) {
        await saveData();
    }

    if (shouldResendPanel) {
        await updatePanel(true);
    } else if (changed) {
        await updatePanel(false);
    }
}

setInterval(() => {
    runChecks().catch(err => console.error('Erro no loop periódico:', err));
}, CHECK_INTERVAL_MS);

// ===== EVENTO READY =====
client.once('ready', async () => {
    console.log(`Bot logado como ${client.user.tag}`);
    await loadData();
    advanceFreedichCycle(Date.now());
    await saveData();
    await updatePanel(true);
});

// ===== MENSAGENS =====
client.on('messageCreate', async (message) => {
    if (message.author.bot) return;

    const text = message.content.trim();

    if (text === '!painel' && message.guild) {
        if (message.deletable) await message.delete().catch(() => null);
        await sendNewPanel(message.channel);
        return;
    }

    if (state.panelChannelId === message.channel.id) {
        setTimeout(() => updatePanel(false), 1000);
    }
});

client.on('voiceStateUpdate', (oldState, newState) => {
    handleVoiceTargetJoin(oldState, newState).catch(err => console.error('Erro no voiceStateUpdate:', err.message));
});

// ===== HELPERS DE INTERAÇÃO =====

async function handleWardrobeWash(interaction, mode) {
    const userId = interaction.user.id;
    const existing = state.wardrobe[userId] || {
        name: interaction.user.username,
        costumeFinishTime: null,
        costumeNotified: false,
        undergarmentFinishTime: null,
        undergarmentNotified: false
    };
    existing.name = interaction.user.username;

    const newFinish = Date.now() + THIRTY_DAYS_MS;
    const newTs = Math.floor(newFinish / 1000);
    let msg = '';

    if (mode === 'both') {
        existing.costumeFinishTime = newFinish;
        existing.costumeNotified = false;
        existing.undergarmentFinishTime = newFinish;
        existing.undergarmentNotified = false;
        msg = `🧼 **Costume e Undergarment lavados!** Ambos renovados para **30 dias** (<t:${newTs}:f> — <t:${newTs}:R>).`;
    } else if (mode === 'costume') {
        existing.costumeFinishTime = newFinish;
        existing.costumeNotified = false;
        const underInfo = existing.undergarmentFinishTime
            ? `\n🩲 Seu **Undergarment** continua para <t:${Math.floor(existing.undergarmentFinishTime / 1000)}:R>.`
            : '';
        msg = `👘 **Apenas Costume lavado!** Renovado para **30 dias** (<t:${newTs}:f> — <t:${newTs}:R>).${underInfo}`;
    } else if (mode === 'under') {
        existing.undergarmentFinishTime = newFinish;
        existing.undergarmentNotified = false;
        const costumeInfo = existing.costumeFinishTime
            ? `\n👘 Seu **Costume** continua para <t:${Math.floor(existing.costumeFinishTime / 1000)}:R>.`
            : '';
        msg = `🩲 **Apenas Undergarment lavado!** Renovado para **30 dias** (<t:${newTs}:f> — <t:${newTs}:R>).${costumeInfo}`;
    }

    state.wardrobe[userId] = existing;
    await saveData();

    if (!interaction.guild && interaction.message?.author?.id === client.user.id) {
        await interaction.update({ content: msg, components: [] });
    } else {
        await replyEphemeral(interaction, { content: msg });
    }
}

// ===== INTERAÇÕES =====
client.on('interactionCreate', async (interaction) => {
    try {
        // ---- BOTÕES ----
        if (interaction.isButton()) {
            const { customId } = interaction;

            // 1. Freedich: MIA
            if (customId === 'freedich_mia') {
                state.freedich.status = 'MIA';
                state.freedich.nextChangeTime = null;
                state.freedich.lastActionTime = null;

                if (state.panelChannelId) {
                    const ch = await client.channels.fetch(state.panelChannelId).catch(() => null);
                    if (ch) await deleteLastAlertMessage(ch);
                }

                await saveData();
                await replyEphemeral(interaction, {
                    content: '⚪ Timer do Freedich marcado como **MIA**. O botão **➕ Adicionar Timer** foi liberado!'
                });
                await updatePanel(true);
                return;
            }

            // 1. Freedich: Adicionar Timer
            if (customId === 'freedich_add_timer') {
                const modal = new ModalBuilder()
                    .setCustomId('modal_freedich_timer')
                    .setTitle('Freedich Gold Trader (Brasília)');

                modal.addComponents(
                    new ActionRowBuilder().addComponents(
                        new TextInputBuilder()
                            .setCustomId('input_hora_entrou')
                            .setLabel('Hora que ENTROU na ilha (HH:MM Brasília)')
                            .setStyle(TextInputStyle.Short)
                            .setRequired(false)
                            .setPlaceholder('Ex: 10:30 (deixe vazio se preencheu abaixo)')
                    ),
                    new ActionRowBuilder().addComponents(
                        new TextInputBuilder()
                            .setCustomId('input_hora_saiu')
                            .setLabel('Hora que SAIU da ilha (HH:MM Brasília)')
                            .setStyle(TextInputStyle.Short)
                            .setRequired(false)
                            .setPlaceholder('Ex: 08:30 (deixe vazio se preencheu acima)')
                    )
                );

                await interaction.showModal(modal);
                return;
            }

            // 2. Wardrobe: Menu Ephemeral individual (ao lado de Adicionar Timer)
            if (customId === 'wardrobe_menu') {
                await replyEphemeral(interaction, buildWardrobeMenuPayload(interaction.user.id));
                return;
            }

            if (customId === 'wardrobe_open_modal') {
                const modal = new ModalBuilder()
                    .setCustomId('modal_wardrobe_time')
                    .setTitle('Costume & Undergarment');

                modal.addComponents(
                    new ActionRowBuilder().addComponents(
                        new TextInputBuilder()
                            .setCustomId('input_costume_dhm')
                            .setLabel('Costume: (dias)(horas)(minutos)')
                            .setStyle(TextInputStyle.Short)
                            .setRequired(false)
                            .setPlaceholder('Ex: (29)(12)(30) ou 29 12 30 (vazio = não alterar)')
                    ),
                    new ActionRowBuilder().addComponents(
                        new TextInputBuilder()
                            .setCustomId('input_undergarment_dhm')
                            .setLabel('Undergarment: (dias)(horas)(minutos)')
                            .setStyle(TextInputStyle.Short)
                            .setRequired(false)
                            .setPlaceholder('Ex: (15)(08)(00) ou 15 8 0 (vazio = não alterar)')
                    )
                );

                await interaction.showModal(modal);
                return;
            }

            if (customId === 'wardrobe_wash_both') {
                await handleWardrobeWash(interaction, 'both');
                return;
            }
            if (customId === 'wardrobe_wash_costume') {
                await handleWardrobeWash(interaction, 'costume');
                return;
            }
            if (customId === 'wardrobe_wash_under') {
                await handleWardrobeWash(interaction, 'under');
                return;
            }

            if (customId === 'wardrobe_clear_mine') {
                delete state.wardrobe[interaction.user.id];
                await saveData();
                await interaction.update(
                    buildWardrobeMenuPayload(interaction.user.id, '🗑️ Seus alertas de Costume e Undergarment foram removidos.')
                );
                return;
            }
        }

        // ---- MODAIS ----
        if (interaction.isModalSubmit()) {
            const { customId } = interaction;

            // 1. Freedich Timer Modal
            if (customId === 'modal_freedich_timer') {
                const entrouRaw = interaction.fields.getTextInputValue('input_hora_entrou').trim();
                const saiuRaw = interaction.fields.getTextInputValue('input_hora_saiu').trim();

                if ((entrouRaw && saiuRaw) || (!entrouRaw && !saiuRaw)) {
                    return replyEphemeral(interaction, {
                        content: '⚠️ Preencha **apenas um** dos campos (a hora que ENTROU **ou** a hora que SAIU).'
                    });
                }

                const isEntrou = Boolean(entrouRaw);
                const eventTs = parseBrasiliaTimeToday(isEntrou ? entrouRaw : saiuRaw);

                if (!eventTs) {
                    return replyEphemeral(interaction, {
                        content: '⚠️ Horário inválido! Use o formato `HH:MM` no horário de Brasília (ex: `08:30` ou `14:00`).'
                    });
                }

                state.freedich.status = isEntrou ? 'ON' : 'OFF';
                state.freedich.lastActionTime = eventTs;
                state.freedich.nextChangeTime = eventTs + TWO_HOURS_MS;

                advanceFreedichCycle(Date.now());

                if (state.panelChannelId) {
                    const ch = await client.channels.fetch(state.panelChannelId).catch(() => null);
                    if (ch) await deleteLastAlertMessage(ch);
                }

                await saveData();

                const nextTs = state.freedich.nextChangeTime;
                const followingTs = nextTs + TWO_HOURS_MS;
                const nextUnix = Math.floor(nextTs / 1000);
                const followingUnix = Math.floor(followingTs / 1000);
                const statusLabel = state.freedich.status === 'ON' ? '🟢 **ON**' : '🔴 **OFF**';
                const nextAction = state.freedich.status === 'ON' ? 'desativa (OFF)' : 'reativa (ON)';
                const followingAction = state.freedich.status === 'ON' ? 'reativa (ON)' : 'desativa (OFF)';

                await replyEphemeral(interaction, {
                    content:
                        `✅ **Timer do Freedich configurado!**\n` +
                        `Status atual: ${statusLabel}\n` +
                        `Próximo evento: ${nextAction} às <t:${nextUnix}:t> (<t:${nextUnix}:R>)\n` +
                        `Depois disso: ${followingAction} às <t:${followingUnix}:t> (<t:${followingUnix}:R>)`
                });

                await updatePanel(true);
                return;
            }

            // 2. Wardrobe Time Modal
            if (customId === 'modal_wardrobe_time') {
                const costumeRaw = interaction.fields.getTextInputValue('input_costume_dhm').trim();
                const underRaw = interaction.fields.getTextInputValue('input_undergarment_dhm').trim();

                if (!costumeRaw && !underRaw) {
                    return replyEphemeral(interaction, {
                        content: '⚠️ Preencha pelo menos um campo (**Costume** ou **Undergarment**).'
                    });
                }

                const costumeMs = costumeRaw ? parseDHM(costumeRaw) : null;
                const underMs = underRaw ? parseDHM(underRaw) : null;

                if (costumeRaw && !costumeMs) {
                    return replyEphemeral(interaction, {
                        content: '⚠️ Tempo do **Costume** inválido! Use `(dias)(horas)(minutos)`, ex: `(29)(12)(30)` ou `29 12 30`.'
                    });
                }
                if (underRaw && !underMs) {
                    return replyEphemeral(interaction, {
                        content: '⚠️ Tempo do **Undergarment** inválido! Use `(dias)(horas)(minutos)`, ex: `(15)(08)(00)` ou `15 8 0`.'
                    });
                }

                const userId = interaction.user.id;
                const entry = state.wardrobe[userId] || {
                    name: interaction.user.username,
                    costumeFinishTime: null,
                    costumeNotified: false,
                    undergarmentFinishTime: null,
                    undergarmentNotified: false
                };
                entry.name = interaction.user.username;

                const now = Date.now();
                const summaryLines = [];

                if (costumeMs) {
                    entry.costumeFinishTime = now + costumeMs;
                    entry.costumeNotified = false;
                    const cTs = Math.floor(entry.costumeFinishTime / 1000);
                    summaryLines.push(`👘 **Costume:** expira em **${formatDuration(costumeMs)}** (<t:${cTs}:f> — <t:${cTs}:R>)`);
                }
                if (underMs) {
                    entry.undergarmentFinishTime = now + underMs;
                    entry.undergarmentNotified = false;
                    const uTs = Math.floor(entry.undergarmentFinishTime / 1000);
                    summaryLines.push(`🩲 **Undergarment:** expira em **${formatDuration(underMs)}** (<t:${uTs}:f> — <t:${uTs}:R>)`);
                }

                state.wardrobe[userId] = entry;
                await saveData();

                await replyEphemeral(interaction, {
                    content:
                        `✅ **Timers salvos!**\n${summaryLines.join('\n')}\n\n` +
                        `📩 Quando expirar, você receberá um aviso no seu **PV** com os botões de lavar (deixe as DMs do servidor liberadas).`
                });
                return;
            }
        }
    } catch (err) {
        console.error('Erro ao processar interação:', err);
        if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
            await replyEphemeral(interaction, { content: '⚠️ Ocorreu um erro ao processar sua ação.' }).catch(() => null);
        }
    }
});

client.login(process.env.DISCORD_TOKEN);
