const { Client, GatewayIntentBits, ActivityType } = require('discord.js');
const {
    joinVoiceChannel,
    createAudioPlayer,
    createAudioResource,
    AudioPlayerStatus,
    NoSubscriberBehavior,
    entersState
} = require('@discordjs/voice');
const { PassThrough } = require('stream');
const http = require('http');
const opus = require('@discordjs/opus');

// ================= CONFIGURAÇÕES =================
const CONFIG = {
    token: process.env.DISCORD_TOKEN,
    guildId: process.env.GUILD_ID,
    channelId: process.env.CHANNEL_ID
};
// ================================================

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

// Inicializa o Encoder Opus (Usando @discordjs/opus)
function initOpus() {
    if (!opusEncoder) {
        // Verifica se o encoder nativo está disponível
        if (!opus.isLoaded()) {
            console.warn("Encoder nativo Opus não encontrado. Tentando carregar opusscript como fallback...");
            // Fallback caso @discordjs/opus não encontre o binário nativo
            try {
                const OpusScript = require('opusscript');
                opusEncoder = new OpusScript({
                    application: 32,
                    bitrate: 32000,
                    channelCount: 2,
                    frameSize: 960,
                    sampleRate: 48000
                });
                // Adiciona um flag para saber qual encoder está sendo usado
                opusEncoder._isOpusScript = true;
            } catch (e) {
                console.error("Nenhum encoder Opus disponível. Instale @discordjs/opus ou opusscript.");
                throw e;
            }
        } else {
            // Usa o encoder nativo do @discordjs/opus
            opusEncoder = new opus.Encoder(48000, 2);
            opusEncoder.setBitrate(32000);
            opusEncoder.setFec(false);
            opusEncoder.setPlc(false);
            opusEncoder.setDtx(false);
            opusEncoder.setApplication(32); // OPUS_APPLICATION_VOIP
            opusEncoder._isOpusScript = false;
        }
    }
}

// Servidor HTTP para manter o serviço ativo no Render
const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Discord Farm Bot is online.');
});

const port = process.env.PORT || 3000;
server.listen(port, () => {
    console.log(`HTTP server running on port ${port}`);
});

// Cria um stream de silêncio Opus
function createSilentOpusStream() {
    initOpus();
    
    const stream = new PassThrough({
        objectMode: false,
        highWaterMark: 65536
    });

    const frameSize = 960;
    const bytesPerFrame = frameSize * 2 * 2; // 48 samples * 2 bytes (16-bit) * 2 channels

    // Buffer de silêncio PCM (zeros)
    const silencePcmBuffer = Buffer.alloc(bytesPerFrame);

    let isRunning = true;

    const writeSilence = () => {
        if (!isRunning || stream.destroyed) {
            return;
        }
        
        if (audioPlayer && (audioPlayer.state.status === AudioPlayerStatus.Idle || 
            audioPlayer.state.status === AudioPlayerStatus.AutoPaused)) {
            return;
        }

        try {
            let opusFrame;
            if (opusEncoder._isOpusScript) {
                // Usa OpusScript
                opusFrame = opusEncoder.encode(silencePcmBuffer);
            } else {
                // Usa @discordjs/opus nativo
                opusFrame = opusEncoder.encode(silencePcmBuffer, frameSize);
            }
            stream.write(opusFrame);
        } catch (error) {
            console.error('Erro ao codificar Opus:', error);
            return;
        }

        setTimeout(writeSilence, 20);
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
            inputType: 'opus',
            inlineVolume: true
        });
        audioPlayer.play(resource);
        console.log('🔊 Transmitindo silêncio Opus (farming horas).');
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
            throw new Error(`Guild ${CONFIG.guildId} não encontrada.`);
        }

        audioConnection = joinVoiceChannel({
            channelId: CONFIG.channelId,
            guildId: CONFIG.guildId,
            adapterCreator: guild.voiceAdapterCreator,
            selfDeaf: true,
            selfMute: false
        });

        await entersState(audioConnection, 'ready', 10000);
        console.log('✅ Conectado ao canal de voz com sucesso.');

        if (!audioPlayer) {
            audioPlayer = createAudioPlayer({
                behaviors: {
                    noSubscriber: NoSubscriberBehavior.Pause,
                    maxMissedFrames: 2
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
        console.error('❌ Erro ao conectar ao canal:', error.message);
        isConnecting = false;
        scheduleReconnect();
    }
}

function scheduleReconnect() {
    if (reconnectTimer) return;
    
    const delay = 10000;
    console.log(`⏳ Agendando reconexão em ${delay / 1000} segundos...`);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        joinChannel();
    }, delay);
}

client.once('ready', async () => {
    console.log(`🤖 Bot logado como ${client.user.tag}`);
    client.user.setPresence({
        activities: [{ name: 'Farming horas...', type: ActivityType.Listening }],
        status: 'online'
    });
    joinChannel();
});

client.on('voiceStateUpdate', (oldState, newState) => {
    if (newState.id === client.user.id && !newState.channelId && !isConnecting) {
        console.log('⚠️ Bot foi desconectado do canal.');
        scheduleReconnect();
    }
});

process.on('unhandledRejection', (err) => {
    console.error('Unhandled Promise Rejection:', err);
});

process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err);
});

if (!CONFIG.token || !CONFIG.guildId || !CONFIG.channelId) {
    console.error("Erro: Variáveis de ambiente faltando.");
    process.exit(1);
}

client.login(CONFIG.token);