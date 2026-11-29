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

// ================= CONFIGURAÇÕES =================
const CONFIG = {
    token: process.env.DISCORD_TOKEN,
    guildId: process.env.GUILD_ID,
    channelId: process.env.CHANNEL_ID
};

// Validação simples para garantir que as variáveis existem
if (!CONFIG.token || !CONFIG.guildId || !CONFIG.channelId) {
    console.error("Erro: Variáveis de ambiente faltando. Defina DISCORD_TOKEN, GUILD_ID e CHANNEL_ID.");
    process.exit(1);
}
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
let lastDisconnectReason = null;

// Função para criar um stream de silêncio PCM contínuo e estável
// Usamos um buffer pré-gerado para evitar backpressure
function createSilentPCMStream() {
    const stream = new PassThrough({
        objectMode: false,
        highWaterMark: 65536 // Aumenta o buffer para evitar backpressure
    });

    const sampleRate = 48000; // Padrão do Discord
    const frameSize = 960;    // 20ms de áudio em 48kHz
    const bytesPerFrame = frameSize * 2; // 16-bit audio (2 bytes por sample)
    
    // Buffer de silêncio (zeros)
    const silenceBuffer = Buffer.alloc(bytesPerFrame);

    // Usamos uma função recursiva com setTimeout para garantir o ritmo correto
    // e evitar sobrecarregar o buffer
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
        
        // Escreve o buffer de silêncio
        stream.write(silenceBuffer);
        
        // Aguarda 20ms para o próximo pacote
        setTimeout(writeSilence, 20);
    };
    
    // Inicia o fluxo
    writeSilence();

    // Limpeza quando o stream for destruído
    stream.on('close', () => {
        isRunning = false;
    });

    return stream;
}

function restartSilentStream() {
    if (!audioPlayer) return;
    
    // Pausa o player atual para limpar o buffer
    audioPlayer.stop(true);
    
    // Pequeno delay para garantir que o buffer foi limpo
    setTimeout(() => {
        const silentStream = createSilentPCMStream();
        
        const resource = createAudioResource(silentStream, {
            inputType: 'pcm',
            inlineVolume: true
        });

        audioPlayer.play(resource);
        console.log('🔊 Transmitindo silêncio (farming horas).');
    }, 500);
}

async function joinChannel() {
    if (isConnecting) return;
    isConnecting = true;

    // Limpa timer de reconexão anterior se existir
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

    try {
        // Destrói conexão anterior se existir
        if (audioConnection) {
            console.log('Destruindo conexão anterior...');
            audioConnection.destroy();
            // Aguarda 3 segundos para garantir que a conexão foi completamente limpa
            // Isso é crucial para evitar o AbortError e loops de reconexão
            await new Promise(resolve => setTimeout(resolve, 3000));
            audioConnection = null;
        }

        const guild = client.guilds.cache.get(CONFIG.guildId);
        if (!guild) {
            throw new Error(`Guild ${CONFIG.guildId} não encontrada.`);
        }

        // Verifica se o bot tem permissão para conectar
        const channel = guild.channels.cache.get(CONFIG.channelId);
        if (!channel) {
            throw new Error(`Canal ${CONFIG.channelId} não encontrado.`);
        }
        
        // Verifica se o canal é de voz
        if (channel.type !== 2 && channel.type !== 'GUILD_VOICE') {
            throw new Error(`Canal ${CONFIG.channelId} não é um canal de voz.`);
        }

        // Cria a conexão
        audioConnection = joinVoiceChannel({
            channelId: CONFIG.channelId,
            guildId: CONFIG.guildId,
            adapterCreator: guild.voiceAdapterCreator,
            selfDeaf: true,
            selfMute: false
        });

        // Aguarda a conexão estabelecer (15 segundos de timeout)
        await entersState(audioConnection, 'ready', 15000);
        console.log('✅ Conectado ao canal de voz com sucesso.');

        // Cria o player se ainda não existe
        if (!audioPlayer) {
            audioPlayer = createAudioPlayer({
                behaviors: {
                    noSubscriber: NoSubscriberBehavior.Pause,
                    maxMissedFrames: 2
                }
            });

            audioConnection.subscribe(audioPlayer);

            // Listener para monitorar o status
            audioPlayer.on('error', (error) => {
                console.error('❌ Erro no Audio Player:', error.message);
            });

            audioPlayer.on('stateChange', (oldState, newState) => {
                console.log(`Status do player: ${oldState.status} -> ${newState.status}`);
                
                // Se o player parar inesperadamente, tenta reiniciar
                if (newState.status === AudioPlayerStatus.Idle) {
                    console.log('Player em Idle. Reiniciando stream...');
                    restartSilentStream();
                }
            });
        }

        restartSilentStream();
        isConnecting = false; // Sucesso, libera o lock

    } catch (error) {
        console.error('❌ Erro ao conectar ao canal:', error.message);
        isConnecting = false; // Libera o lock para tentar novamente
        scheduleReconnect();
    }
}

function scheduleReconnect() {
    if (reconnectTimer) return;
    
    // Backoff exponencial: espera mais a cada falha
    const baseDelay = 5000; // 5 segundos
    const maxDelay = 60000; // 60 segundos
    
    // Calcula o delay com backoff
    const delay = Math.min(baseDelay * Math.pow(1.5, reconnectTimer ? 1 : 0), maxDelay);
    
    console.log(`⏳ Agendando reconexão em ${delay / 1000} segundos...`);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        joinChannel();
    }, delay);
}

// Eventos do Cliente
client.once('ready', async () => {
    console.log(`🤖 Bot logado como ${client.user.tag}`);
    client.user.setPresence({
        activities: [{ name: 'Farming horas...', type: ActivityType.Listening }],
        status: 'online'
    });
    
    // Conecta ao canal
    joinChannel();
});

// Reconexão automática se for desconectado
client.on('voiceStateUpdate', (oldState, newState) => {
    // Se o bot foi desconectado e não está tentando conectar
    if (newState.id === client.user.id && !newState.channelId && !isConnecting) {
        console.log('⚠️ Bot foi desconectado do canal.');
        scheduleReconnect();
    }
});

// Monitora o estado da conexão de voz
client.on('debug', (msg) => {
    // Loga mensagens de debug do voice gateway
    if (msg.includes('VOICE') || msg.includes('voice')) {
        console.log('🔊 [Voice Debug]:', msg);
    }
});

// Tratar erros globais
process.on('unhandledRejection', (err) => {
    console.error('Unhandled Promise Rejection:', err);
});

process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err);
});

// Login
if (!CONFIG.token || CONFIG.token === 'SEU_TOKEN_AQUI') {
    console.error('❌ Configure o CONFIG.token no arquivo index.js antes de rodar.');
    process.exit(1);
}

client.login(CONFIG.token);