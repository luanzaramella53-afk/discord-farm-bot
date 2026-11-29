const { Client, GatewayIntentBits, ActivityType } = require('discord.js');
const {
    joinVoiceChannel,
    createAudioPlayer,
    createAudioResource,
    AudioPlayerStatus,
    NoSubscriberBehavior,
    entersState,
    VoiceConnectionStatus
} = require('@discordjs/voice');
const { PassThrough } = require('stream');
const http = require('http');

// Carrega o encoder Opus
let opus;
try {
    opus = require('@discordjs/opus');
    console.log("✅ @discordjs/opus carregado. Keys:", Object.keys(opus));
} catch (e) {
    console.error("❌ Falha ao carregar @discordjs/opus:", e.message);
    process.exit(1);
}

// ================= CONFIGURAÇÕES =================
const CONFIG = {
    token: process.env.DISCORD_TOKEN,
    guildId: process.env.GUILD_ID,
    channelId: process.env.CHANNEL_ID,
    presenceText: process.env.PRESENCE_TEXT || "𝐃𝐞𝐯𝐞𝐥𝐨𝐩𝐞𝐝 𝐛𝐲: @Ansiedade '00⛧"
};
// ================================================

// Validação
if (!CONFIG.token || !CONFIG.guildId || !CONFIG.channelId) {
    console.error("❌ Erro: Variáveis de ambiente faltando. Defina DISCORD_TOKEN, GUILD_ID e CHANNEL_ID.");
    process.exit(1);
}

// Verificação básica do formato do token
if (!CONFIG.token.includes('.') || CONFIG.token.split('.').length !== 3) {
    console.error("❌ Erro: O token parece inválido. Ele deve ter 3 partes separadas por pontos.");
    process.exit(1);
}

// Intenções: Precisamos de Guilds (para ver o servidor) e GuildVoiceStates (para saber quando é desconectado)
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates
    ]
});

let audioPlayer;
let audioConnection;
let isConnecting = false;
let reconnectTimer = null;
let opusEncoder;

// Inicializa o Encoder Opus
function initOpus() {
    if (opusEncoder) return opusEncoder;

    try {
        let EncoderClass = null;

        if (opus.OpusEncoder) {
            EncoderClass = opus.OpusEncoder;
        } else if (opus.Encoder) {
            EncoderClass = opus.Encoder;
        } else if (opus.default && opus.default.OpusEncoder) {
            EncoderClass = opus.default.OpusEncoder;
        }

        if (!EncoderClass) {
            throw new Error("Classe Encoder não encontrada. Keys: " + Object.keys(opus).join(", "));
        }

        opusEncoder = new EncoderClass(48000, 2);
        
        if (typeof opusEncoder.setBitrate === 'function') opusEncoder.setBitrate(32000);
        if (typeof opusEncoder.setFec === 'function') opusEncoder.setFec(false);
        if (typeof opusEncoder.setPlc === 'function') opusEncoder.setPlc(false);
        if (typeof opusEncoder.setDtx === 'function') opusEncoder.setDtx(false);
        if (typeof opusEncoder.setApplication === 'function') opusEncoder.setApplication(32);

        console.log("✅ Encoder Opus inicializado.");
        return opusEncoder;
    } catch (error) {
        console.error("❌ Falha ao inicializar o Encoder Opus:", error);
        throw error;
    }
}

// Servidor HTTP para Render
const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Self-Bot Farming Online.');
});
server.listen(process.env.PORT || 3000, () => {
    console.log(`HTTP server running on port ${process.env.PORT || 3000}`);
});

// Stream de Silêncio com Jitter Humano
function createSilentOpusStream() {
    const encoder = initOpus();
    const stream = new PassThrough({
        objectMode: false,
        highWaterMark: 65536
    });

    const frameSize = 960; // 20ms
    const bytesPerFrame = frameSize * 2 * 2;
    const silencePcmBuffer = Buffer.alloc(bytesPerFrame);

    let isRunning = true;

    const writeSilence = () => {
        if (!isRunning || stream.destroyed) return;
        if (!audioPlayer || audioPlayer.state.status === AudioPlayerStatus.Idle) return;

        try {
            const opusFrame = encoder.encode(silencePcmBuffer, frameSize);
            stream.write(opusFrame);
        } catch (error) {
            console.error('Erro ao codificar Opus:', error);
            return;
        }

        // Jitter Humano: Variação entre 19ms e 21ms para parecer menos "robótico"
        const jitter = (Math.random() * 2) - 1; // -1 a 1
        const delay = 20 + jitter; 
        setTimeout(writeSilence, delay);
    };

    writeSilence();

    stream.on('close', () => {
        isRunning = false;
    });

    return stream;
}

function restartSilentStream() {
    if (!audioPlayer) return;

    audioPlayer.stop(true);

    setTimeout(() => {
        const silentStream = createSilentOpusStream();
        const resource = createAudioResource(silentStream, {
            inputType: 'opus'
        });
        audioPlayer.play(resource);
        console.log('🔊 Transmitindo silêncio (Self-Bot).');
    }, 500);
}

async function joinChannel() {
    if (isConnecting) return;
    isConnecting = true;

    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

    try {
        if (audioConnection) {
            console.log('Destruindo conexão anterior...');
            audioConnection.destroy();
            await new Promise(resolve => setTimeout(resolve, 2000));
            audioConnection = null;
        }

        const guild = client.guilds.cache.get(CONFIG.guildId);
        if (!guild) {
            throw new Error(`Guild ${CONFIG.guildId} não encontrada no cache.`);
        }

        // Verifica se a conta (self) já está em um canal
        const me = client.user;
        if (me.voice && me.voice.channelId) {
            console.log(`⚠️ Conta já está no canal: ${me.voice.channelId}. Tentando reconectar...`);
        }

        audioConnection = joinVoiceChannel({
            channelId: CONFIG.channelId,
            guildId: CONFIG.guildId,
            adapterCreator: guild.voiceAdapterCreator,
            selfDeaf: true,
            selfMute: false
        });

        await entersState(audioConnection, VoiceConnectionStatus.Ready, 10000);
        console.log('✅ Conectado ao canal de voz (Self-Bot).');

        if (!audioPlayer) {
            audioPlayer = createAudioPlayer({
                behaviors: {
                    noSubscriber: NoSubscriberBehavior.Pause,
                    maxMissedFrames: 5
                }
            });

            audioConnection.subscribe(audioPlayer);

            audioPlayer.on('error', (error) => {
                console.error('❌ Erro no Audio Player:', error.message);
            });

            audioPlayer.on('stateChange', (oldState, newState) => {
                if (newState.status === AudioPlayerStatus.Idle) {
                    console.log('Player em Idle. Reiniciando stream...');
                    restartSilentStream();
                }
            });
        }

        restartSilentStream();
        isConnecting = false;

    } catch (error) {
        console.error('❌ Erro ao conectar:', error.message);
        isConnecting = false;
        scheduleReconnect();
    }
}

function scheduleReconnect() {
    if (reconnectTimer) return;
    // Adiciona jitter na reconexão também (9s a 11s)
    const delay = 10000 + (Math.random() * 2000 - 1000); 
    console.log(`⏳ Reconectando em ${Math.round(delay / 1000)}s...`);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        joinChannel();
    }, delay);
}

// Evento de Login (Self-Bot)
client.once('ready', async () => {
    console.log(`🤖 Self-Bot logado como ${client.user.tag} (ID: ${client.user.id})`);
    
    // Define a presença
    client.user.setPresence({
        activities: [{ 
            name: CONFIG.presenceText,
            type: ActivityType.Listening 
        }],
        status: 'online'
    });

    joinChannel();
});

// Monitora desconexões
client.on('voiceStateUpdate', (oldState, newState) => {
    // Verifica se é a própria conta
    if (newState.id === client.user.id) {
        if (!newState.channelId && !isConnecting) {
            console.log('⚠️ Self-Bot foi desconectado do canal.');
            scheduleReconnect();
        }
    }
});

// Tratamento de erros de rede
process.on('unhandledRejection', (err) => {
    console.error('Unhandled Promise Rejection:', err);
});

process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err);
});

// Inicia o login
client.login(CONFIG.token);