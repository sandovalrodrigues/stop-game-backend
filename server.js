const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

const rooms = {};

const CAT_LABELS = {
  animal: 'Animal', nome: 'Nome de pessoa', lugar: 'Cidade / País',
  objeto: 'Objeto', corpo: 'Parte do corpo', fruta: 'Fruta / Vegetal',
  profissao: 'Profissão', filme: 'Filme / Série', marca: 'Marca famosa', cor: 'Cor'
};

const LETTERS = 'ABCDEFGHIJLMNOPRSTV'.split('');

function generateCode() {
  return Math.random().toString(36).substr(2, 6).toUpperCase();
}

function generateLetter(usedLetters) {
  const unused = LETTERS.filter(l => !usedLetters.includes(l));
  const pool = unused.length > 0 ? unused : LETTERS;
  return pool[Math.floor(Math.random() * pool.length)];
}

async function validateAnswers(letter, categories, answers) {
  const players = Object.keys(answers);
  const prompt = `Você é o juiz do jogo Stop. A letra da rodada é "${letter}".
Analise as respostas e atribua pontos:
- 10 pontos: resposta válida e ÚNICA
- 5 pontos: resposta válida mas REPETIDA
- 0 pontos: inválida, em branco, ou não começa com "${letter}"

${categories.map(cat => `CATEGORIA: ${CAT_LABELS[cat] || cat}\n${players.map(p => `  ${p}: "${answers[p][cat] || '(em branco)'}"`).join('\n')}`).join('\n\n')}

Responda APENAS com JSON válido sem texto extra:
{"scores": {${players.map(p => `"${p}": {${categories.map(c => `"${c}": 0`).join(', ')}}`).join(', ')}}}`;

  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 1000,
        messages: [{ role: 'user', content: prompt }]
      })
    });
    const data = await res.json();
    const text = data.content.map(i => i.text || '').join('');
    return JSON.parse(text.replace(/```json|```/g, '').trim()).scores;
  } catch (e) {
    console.error('Erro IA, usando fallback:', e.message);
    const scores = {};
    players.forEach(p => {
      scores[p] = {};
      categories.forEach(cat => {
        const word = (answers[p][cat] || '').trim();
        if (!word || !word.toUpperCase().startsWith(letter)) {
          scores[p][cat] = 0;
        } else {
          const dups = players.filter(op => op !== p &&
            (answers[op][cat] || '').trim().toLowerCase() === word.toLowerCase());
          scores[p][cat] = dups.length > 0 ? 5 : 10;
        }
      });
    });
    return scores;
  }
}

function endRound(roomCode) {
  const room = rooms[roomCode];
  if (!room || !room.roundActive) return;
  room.roundActive = false;
  if (room.timer) clearInterval(room.timer);
  io.to(roomCode).emit('round_ended', {});

  validateAnswers(room.currentLetter, room.config.categories, room.answers)
    .then(scores => {
      Object.entries(scores).forEach(([player, catScores]) => {
        const total = Object.values(catScores).reduce((a, b) => a + b, 0);
        if (!room.totalScores[player]) room.totalScores[player] = 0;
        room.totalScores[player] += total;
      });
      io.to(roomCode).emit('show_results', {
        letter: room.currentLetter,
        answers: room.answers,
        roundScores: scores,
        totalScores: room.totalScores,
        currentRound: room.currentRound,
        totalRounds: room.config.rounds
      });
    });
}

function startRound(roomCode) {
  const room = rooms[roomCode];
  if (!room) return;
  room.currentRound++;
  room.currentLetter = generateLetter(room.usedLetters);
  room.usedLetters.push(room.currentLetter);
  room.answers = {};
  room.submittedPlayers = new Set();
  room.roundActive = true;
  room.timeLeft = room.config.time;

  io.to(roomCode).emit('round_start', {
    letter: room.currentLetter,
    round: room.currentRound,
    totalRounds: room.config.rounds,
    time: room.config.time,
    categories: room.config.categories
  });

  room.timer = setInterval(() => {
    room.timeLeft--;
    io.to(roomCode).emit('tick', { timeLeft: room.timeLeft });
    if (room.timeLeft <= 0) {
      clearInterval(room.timer);
      endRound(roomCode);
    }
  }, 1000);
}

io.on('connection', (socket) => {
  socket.on('create_room', ({ name, config }) => {
    const code = generateCode();
    rooms[code] = {
      code, host: name,
      players: { [name]: { name, socketId: socket.id } },
      config, currentRound: 0, usedLetters: [],
      answers: {}, submittedPlayers: new Set(),
      totalScores: { [name]: 0 },
      roundActive: false, timer: null, timeLeft: 0, currentLetter: ''
    };
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.name = name;
    socket.emit('room_created', { code, config });
    io.to(code).emit('players_update', { players: rooms[code].players });
  });

  socket.on('join_room', ({ name, code }) => {
    const room = rooms[code];
    if (!room) { socket.emit('error', { message: 'Sala não encontrada!' }); return; }
    if (room.players[name]) { socket.emit('error', { message: 'Apelido já em uso nessa sala.' }); return; }
    room.players[name] = { name, socketId: socket.id };
    room.totalScores[name] = 0;
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.name = name;
    socket.emit('room_joined', { code, config: room.config, host: room.host, players: room.players });
    io.to(code).emit('players_update', { players: room.players });
  });

  socket.on('start_game', () => {
    const { roomCode, name } = socket.data;
    const room = rooms[roomCode];
    if (!room || room.host !== name) return;
    io.to(roomCode).emit('game_started');
    startRound(roomCode);
  });

  socket.on('submit_answers', ({ answers }) => {
    const { roomCode, name } = socket.data;
    const room = rooms[roomCode];
    if (!room || !room.roundActive || room.submittedPlayers.has(name)) return;
    room.answers[name] = answers;
    room.submittedPlayers.add(name);
    io.to(roomCode).emit('player_submitted', {
      name, submitted: room.submittedPlayers.size,
      total: Object.keys(room.players).length
    });
    if (room.submittedPlayers.size >= Object.keys(room.players).length) {
      clearInterval(room.timer);
      endRound(roomCode);
    }
  });

  socket.on('next_round', () => {
    const { roomCode, name } = socket.data;
    const room = rooms[roomCode];
    if (!room || room.host !== name) return;
    if (room.currentRound >= room.config.rounds) {
      io.to(roomCode).emit('game_over', { totalScores: room.totalScores });
    } else {
      startRound(roomCode);
    }
  });

  socket.on('disconnect', () => {
    const { roomCode, name } = socket.data || {};
    if (!roomCode || !rooms[roomCode]) return;
    delete rooms[roomCode].players[name];
    io.to(roomCode).emit('players_update', { players: rooms[roomCode].players });
    if (Object.keys(rooms[roomCode].players).length === 0) {
      if (rooms[roomCode].timer) clearInterval(rooms[roomCode].timer);
      delete rooms[roomCode];
    }
  });
});

app.get('/', (req, res) => res.json({ status: 'ok' }));

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => console.log(`Servidor rodando na porta ${PORT}`));