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
    // Log para debug: Verifique os logs do Render para ver o que foi carregado
    console.log("✅ @discordjs/opus carregado. Keys:", Object.keys(opus));
    console.log("✅ Tipo do objeto opus:", typeof opus);
    console.log("✅ Has Encoder property?", 'Encoder' in opus);
    console.log("✅ Has default property?", 'default' in opus);
    
    // Se a versão mais recente usar exportação padrão, ajuste aqui
    // Em algumas versões, a classe pode estar em opus.default ou ser o próprio opus
    if (typeof opus !== 'function' && !opus.Encoder) {
        console.warn("⚠️ Estrutura inesperada do @discordjs/opus. Tentando fallbacks...");
    }
} catch (e) {
    console.error("❌ Falha ao carregar @discordjs/opus:", e.message);
    process.exit(1);
}

// ... (restante do seu código)

// Inicializa o Encoder Opus
function initOpus() {
    if (opusEncoder) return opusEncoder;

    try {
        // 1. Identifica a classe correta
        // O log mostrou que a key é 'OpusEncoder'
        let EncoderClass = null;

        if (opus.OpusEncoder) {
            EncoderClass = opus.OpusEncoder;
            console.log("Usando classe: opus.OpusEncoder");
        } else if (opus.Encoder) {
            EncoderClass = opus.Encoder;
            console.log("Usando classe: opus.Encoder");
        } else if (opus.default && opus.default.OpusEncoder) {
            EncoderClass = opus.default.OpusEncoder;
            console.log("Usando classe: opus.default.OpusEncoder");
        }

        if (!EncoderClass) {
            throw new Error("Classe Encoder não encontrada. Keys disponíveis: " + Object.keys(opus).join(", "));
        }

        // 2. Instancia o encoder
        // sampleRate: 48000, channels: 2 (estéreo)
        opusEncoder = new EncoderClass(48000, 2);
        
        // 3. Configura as opções
        // Verificamos se os métodos existem para evitar erros se a API mudar novamente
        if (typeof opusEncoder.setBitrate === 'function') {
            opusEncoder.setBitrate(32000); // 32kbps
        }
        if (typeof opusEncoder.setFec === 'function') {
            opusEncoder.setFec(false);
        }
        if (typeof opusEncoder.setPlc === 'function') {
            opusEncoder.setPlc(false);
        }
        if (typeof opusEncoder.setDtx === 'function') {
            opusEncoder.setDtx(false);
        }
        if (typeof opusEncoder.setApplication === 'function') {
            opusEncoder.setApplication(32); // OPUS_APPLICATION_VOIP
        }

        console.log("✅ Encoder Opus inicializado com sucesso.");
        return opusEncoder;

    } catch (error) {
        console.error("❌ Falha ao inicializar o Encoder Opus:", error);
        throw error;
    }
}

// ================= CONFIGURAÇÕES =================
const CONFIG = {
    token: process.env.DISCORD_TOKEN,
    guildId: process.env.GUILD_ID,
    channelId: process.env.CHANNEL_ID
};
// ================================================

// Validação
if (!CONFIG.token || !CONFIG.guildId || !CONFIG.channelId) {
    console.error("❌ Erro: Variáveis de ambiente faltando. Defina DISCORD_TOKEN, GUILD_ID e CHANNEL_ID.");
    process.exit(1);
}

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
        // API moderna do @discordjs/opus (0.9+)
        // sampleRate: 48000, channels: 2 (estéreo)
        opusEncoder = new opus.Encoder(48000, 2);
        opusEncoder.setBitrate(32000); // 32kbps
        opusEncoder.setFec(false);
        opusEncoder.setPlc(false);
        opusEncoder.setDtx(false); // Importante: Garante que pacotes sejam enviados mesmo no silêncio
        opusEncoder.setApplication(32); // OPUS_APPLICATION_VOIP
        console.log("✅ Encoder Opus inicializado com sucesso.");
        return opusEncoder;
    } catch (error) {
        console.error("❌ Falha ao inicializar o Encoder Opus:", error);
        throw error;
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
    const encoder = initOpus();

    const stream = new PassThrough({
        objectMode: false,
        highWaterMark: 65536
    });

    // 960 samples = 20ms de áudio em 48kHz
    const frameSize = 960;
    // 960 samples * 2 bytes (16-bit) * 2 channels (estéreo)
    const bytesPerFrame = frameSize * 2 * 2;

    // Buffer de silêncio PCM (todos zeros)
    const silencePcmBuffer = Buffer.alloc(bytesPerFrame);

    let isRunning = true;

    const writeSilence = () => {
        if (!isRunning || stream.destroyed) {
            return;
        }

        // Verifica se o player está ativo
        if (audioPlayer && (audioPlayer.state.status === AudioPlayerStatus.Idle || 
            audioPlayer.state.status === AudioPlayerStatus.AutoPaused)) {
            return;
        }

        try {
            // Codifica o PCM mudo para Opus
            const opusFrame = encoder.encode(silencePcmBuffer, frameSize);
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
        // CORREÇÃO: Removi inlineVolume: true. Não é necessário para Opus puro.
        const resource = createAudioResource(silentStream, {
            inputType: 'opus'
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
            selfMute: false // Garante que o bot envie pacotes de áudio
        });

        // CORREÇÃO: Use a enumeração VoiceConnectionStatus.Ready
        await entersState(audioConnection, VoiceConnectionStatus.Ready, 10000);
        console.log('✅ Conectado ao canal de voz com sucesso.');

        if (!audioPlayer) {
            audioPlayer = createAudioPlayer({
                behaviors: {
                    noSubscriber: NoSubscriberBehavior.Pause,
                    maxMissedFrames: 5 // Aumentado para 5 (100ms) para tolerar oscilações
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

client.login(CONFIG.token);