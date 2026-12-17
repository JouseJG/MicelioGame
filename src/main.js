import { languageControl, localizeApp, setLanguage, translateText } from './i18n.js'
import './style.css'

const app = document.querySelector('#app')
const ROOM_STORAGE = 'micelio-online-room'
const BOARD_SIZE = 9
const RESOURCE_INTERVAL = 5
const WIN_SCORE = 18
const nutrientCells = new Set(['4,1', '2,2', '6,2', '3,3', '5,3', '2,4', '3,4', '4,3', '4,4', '4,5', '5,4', '6,4', '3,5', '5,5', '2,6', '6,6', '4,7'])
const NUTRIENT_WIN_PERCENT = 40
const NUTRIENT_WIN_REQUIRED = Math.ceil(nutrientCells.size * NUTRIENT_WIN_PERCENT / 100)
const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.replace(/\/$/, '')
const supabaseKey = import.meta.env.VITE_SUPABASE_ANON_KEY

let roomSession = JSON.parse(localStorage.getItem(ROOM_STORAGE) || 'null')
let game = null
let realtimeSocket = null
let refreshTimer = null
let clockTimer = null
let heartbeatTimer = null
let reconnectTimer = null
let reconnectAttempts = 0
let socketGeneration = 0
let realtimeStatus = 'connecting'
let busy = false
let refreshInFlight = false
let aiTickInFlight = false
let resolveInvasionsInFlight = false
let lastResolveAttempt = 0

const escapeHtml = (value = '') => String(value).replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]))

function renderLanding(message = '') {
  app.innerHTML = `
    <main class="landing-shell">
      <header class="topbar"><a class="wordmark" href="/" aria-label="Micelio inicio"><img class="brand-mushroom" src="/mushroom.svg" alt="" /> micelio<span class="wordmark-dot">.</span></a><span class="top-note"><span class="online-dot"></span> JUEGO ONLINE · 1 VS 1</span>${languageControl()}</header>
      <section class="hero-panel">
        <div class="hero-copy"><span class="eyebrow"><span class="eyebrow-line"></span> UN BOSQUE. DOS COLONIAS.</span><h1>Todo empieza<br />bajo la <em>superficie.</em></h1><p class="hero-description">Extiende tu micelio, encuentra nutrientes y conquista el bosque antes que tu rival. Sin turnos. Cada decisión cuenta.</p><div class="hero-points"><span><b>01</b> Expándete en red</span><span><b>02</b> Reclama nutrientes</span><span><b>03</b> Alcanza 18 puntos</span></div></div>
        <div class="hero-art" aria-hidden="true"><div class="sun-halo"></div><div class="cap cap-one"></div><div class="cap cap-two"></div><div class="cap cap-three"></div><div class="stem stem-one"></div><div class="stem stem-two"></div><div class="stem stem-three"></div><div class="mycelium-lines"></div><span class="art-label label-one">SUELO FÉRTIL</span><span class="art-label label-two">MICELIO ACTIVO</span><span class="art-coordinate">42° N · BOSQUE VIVO</span></div>
      </section>
      <section class="lobby-grid"><div class="lobby-card create-card"><div class="card-heading"><span class="card-icon">＋</span><span class="card-kicker">NUEVA PARTIDA</span></div><h2>Abre una sala</h2><p>Crea un bosque y comparte el código con tu contrincante.</p><label for="create-name">Tu nombre</label><input id="create-name" maxlength="18" placeholder="Ej. Seta del bosque" autocomplete="nickname" /><button id="create-room" class="primary-button">Crear sala <span>↗</span></button><button id="create-ai-room" class="ai-button">Jugar contra la IA <span>✳</span></button></div><div class="lobby-card join-card"><div class="card-heading"><span class="card-icon join-icon">⇥</span><span class="card-kicker">YA TIENES CÓDIGO</span></div><h2>Únete al juego</h2><p>Entra en una sala abierta y empieza a colonizar.</p><label for="join-name">Tu nombre</label><input id="join-name" maxlength="18" placeholder="¿Cómo te llamas?" autocomplete="nickname" /><label for="join-code">Código de sala</label><input id="join-code" class="code-input" maxlength="6" placeholder="EJ. 4A8F2C" autocomplete="off" /><button id="join-room" class="secondary-button">Unirme a la sala <span>→</span></button></div></section>
      <footer class="landing-footer"><span>UN JUEGO DE ESTRATEGIA MICELIAR</span><span>CRECE EN SILENCIO. CONQUISTA EN RED.</span></footer>
      <div id="toast" class="toast ${message ? 'visible' : ''}" role="status">${escapeHtml(message)}</div>
      ${!supabaseUrl || !supabaseKey ? '<aside class="config-banner">Falta configurar VITE_SUPABASE_URL y VITE_SUPABASE_ANON_KEY en .env.local.</aside>' : ''}
    </main>`
  localizeApp(app)
  bindLanguageSelector()
  document.querySelector('#create-room').addEventListener('click', () => createRoom(document.querySelector('#create-name').value))
  document.querySelector('#create-ai-room').addEventListener('click', () => createAiRoom(document.querySelector('#create-name').value))
  document.querySelector('#join-room').addEventListener('click', () => joinRoom(document.querySelector('#join-name').value, document.querySelector('#join-code').value))
  document.querySelector('#join-code').addEventListener('input', (event) => { event.target.value = event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') })
  if (!supabaseUrl || !supabaseKey) document.querySelectorAll('#create-room, #create-ai-room, #join-room').forEach((button) => { button.disabled = true })
}

// Supabase PostgREST RPC through fetch: no Supabase SDK dependency.
async function rpc(name, args = {}) {
  if (!supabaseUrl || !supabaseKey) throw new Error('Configura Supabase en .env.local para empezar.')
  const response = await fetch(`${supabaseUrl}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  })
  const payload = await response.json().catch(() => ({}))
  if (payload.code === 'PGRST202') {
    throw new Error('Supabase aún no tiene esta función RPC. Ejecuta supabase/micelio.sql en Dashboard → SQL Editor y vuelve a intentarlo.')
  }
  if (payload.code === '42883') {
    throw new Error('PostgreSQL no encuentra una función necesaria. Vuelve a ejecutar la versión actualizada de supabase/micelio.sql en Dashboard → SQL Editor y recarga la app.')
  }
  if (!response.ok) throw new Error(payload.message || payload.details || 'No se pudo conectar con Supabase.')
  return payload
}

async function createRoom(name) {
  if (!name.trim()) return showToast('Escribe tu nombre para crear una sala.')
  await withBusy('#create-room', async () => {
    const result = await rpc('micelio_create_room', { p_name: name.trim() })
    saveSession(result)
    enterGame(result.state)
  })
}

async function createAiRoom(name) {
  if (!name.trim()) return showToast('Escribe tu nombre para empezar una partida.')
  await withBusy('#create-ai-room', async () => {
    const result = await rpc('micelio_create_ai_room', { p_name: name.trim() })
    saveSession(result)
    enterGame(result.state)
  })
}

async function joinRoom(name, code) {
  if (!name.trim()) return showToast('Escribe tu nombre antes de unirte.')
  if (code.trim().length !== 6) return showToast('El código de sala tiene 6 caracteres.')
  await withBusy('#join-room', async () => {
    const result = await rpc('micelio_join_room', { p_code: code.trim().toUpperCase(), p_name: name.trim() })
    saveSession(result)
    enterGame(result.state)
  })
}

function saveSession(result) {
  roomSession = { code: result.code, playerKey: result.player_key, seat: result.seat }
  localStorage.setItem(ROOM_STORAGE, JSON.stringify(roomSession))
}

async function resumeGame() {
  if (!roomSession || !supabaseUrl || !supabaseKey) return renderLanding()
  try { enterGame(await rpc('micelio_get_game', { p_code: roomSession.code })) }
  catch {
    localStorage.removeItem(ROOM_STORAGE)
    roomSession = null
    renderLanding('No se pudo recuperar esa partida. Crea una nueva sala.')
  }
}

function enterGame(state) {
  game = state
  realtimeStatus = 'connecting'
  renderGame()
  connectRealtime()
  startRefresh()
}

function renderGame() {
  if (!game || !roomSession) return
  const mySeat = Number(roomSession.seat)
  const opponentSeat = mySeat === 1 ? 2 : 1
  const me = game.players?.[mySeat]
  const opponent = game.players?.[opponentSeat]
  const myScore = Number(game.scores?.[mySeat] || 0)
  const opponentScore = Number(game.scores?.[opponentSeat] || 0)
  const myNutrients = countOwnedNutrients(mySeat)
  const opponentNutrients = countOwnedNutrients(opponentSeat)
  const remaining = Math.max(0, WIN_SCORE - Math.max(myScore, opponentScore))
  const statusText = game.status === 'finished' ? 'PARTIDA FINALIZADA' : game.status === 'playing' ? 'COLONIA ACTIVA' : 'ESPERANDO RIVAL'
  const winnerName = game.players?.[game.winner]?.name || 'El bosque'
  const enemyBaseKey = mySeat === 1 ? '7,4' : '1,4'
  const ownBaseKey = mySeat === 1 ? '1,4' : '7,4'
  const baseVictory = Number(game.board?.[enemyBaseKey]) === mySeat || Number(game.board?.[ownBaseKey]) === opponentSeat
  const winnerNutrients = Number(game.winner) === mySeat ? myNutrients : opponentNutrients
  const territoryVictory = Math.max(myScore, opponentScore) >= WIN_SCORE && winnerNutrients >= NUTRIENT_WIN_REQUIRED
  const finishTitle = baseVictory
    ? Number(game.winner) === mySeat ? '¡Has infectado el hongo rival!' : '¡Han infectado tu hongo!'
    : territoryVictory ? Number(game.winner) === mySeat ? '¡Has dominado las zonas fértiles!' : 'El rival domina el bosque'
      : Number(game.winner) === mySeat ? '¡Has conquistado el claro!' : 'El rival se queda el bosque'
  const finishDescription = baseVictory
    ? Number(game.winner) === mySeat ? 'La infección llegó hasta el hongo enemigo. Victoria para tu colonia.' : `${winnerName} ha infectado tu hongo y conquistado la colonia.`
    : territoryVictory ? `Tu colonia alcanzó ${WIN_SCORE} territorios y controló ${NUTRIENT_WIN_REQUIRED} zonas de nutrientes.`
      : Number(game.winner) === mySeat ? 'Tu red ha conectado suficientes territorios. ¡Victoria para tu colonia!'
      : `${winnerName} ha llegado antes a ${WIN_SCORE} territorios. La próxima partida puede ser tuya.`

  app.innerHTML = `
    <main class="game-shell"><header class="game-header"><a class="wordmark" href="#" id="home-link"><img class="brand-mushroom" src="/mushroom.svg" alt="" /> micelio<span class="wordmark-dot">.</span></a><div class="room-chip"><span class="online-dot"></span> SALA <strong>${escapeHtml(roomSession.code)}</strong><button id="copy-code" aria-label="Copiar código">COPIAR</button></div>${languageControl()}<button id="leave-game" class="leave-button">Salir <span>↗</span></button></header>
    <section class="game-layout"><aside class="game-sidebar"><div class="game-overline">BOSQUE EN TIEMPO REAL <span class="live-badge"><i></i> <span id="realtime-status">${game.mode === 'ai' ? 'VS IA' : realtimeStatusLabel()}</span></span></div><h1>La red<br /><em>subterránea.</em></h1><p class="game-intro">Conquista 18 casillas o invade el hongo rival. Tendrá 8 segundos para defenderse; si el contador llega a 0, ganas.</p><div class="scoreboard"><div class="player-card ${mySeat === 1 ? 'player-moss' : 'player-coral'}"><span class="player-symbol">${mySeat === 1 ? '✳' : '✣'}</span><div class="player-info"><strong>${escapeHtml(me?.name || 'Tú')}</strong><small>Tu colonia</small></div><strong class="player-score">${myScore}<small> pts</small></strong></div><div class="score-divider"><span>VS</span><i></i><i></i><i></i></div><div class="player-card ${opponentSeat === 1 ? 'player-moss' : 'player-coral'}"><span class="player-symbol">${opponent ? (opponentSeat === 1 ? '✳' : '✣') : '◌'}</span><div class="player-info"><strong>${escapeHtml(opponent?.name || 'Esperando rival…')}</strong><small>${game.mode === 'ai' ? 'Inteligencia del bosque' : opponent ? 'Colonia rival' : 'Comparte el código para jugar'}</small></div><strong class="player-score">${opponentScore}<small> pts</small></strong></div></div>
    <div class="spore-panel"><div><span>ESPORAS DISPONIBLES</span><strong id="spore-count">${getSpores(mySeat)}</strong></div><div class="spore-icon">✳</div><small id="spore-income">+${getSporeIncome(mySeat)} esporas cada ${RESOURCE_INTERVAL}s · ${countOwnedNutrients(mySeat)} nutrientes bajo tu control</small></div><div class="goal-panel"><div class="goal-heading"><span>OBJETIVO</span><strong>${remaining} pts para ganar</strong></div><div class="goal-track"><span style="width:${Math.min(100, Math.max(myScore, opponentScore) / WIN_SCORE * 100)}%"></span></div><small>18 territorios + ${NUTRIENT_WIN_REQUIRED} zonas de nutrientes, o infecta el hongo</small></div>
    <div class="game-status"><span class="status-pulse"></span><div><strong>${statusText}</strong><small>${game.status === 'waiting' ? 'La partida empieza cuando se una alguien.' : game.status === 'finished' ? (game.winner === mySeat ? '¡Tu colonia ha conquistado el bosque!' : 'Tu rival ha conquistado el bosque.') : 'La red crece en tiempo real.'}</small></div></div><button id="new-game" class="text-button">← Volver al inicio</button></aside>
    <section class="board-section"><div class="board-topline"><div><span class="section-overline">EL CLARO</span><h2>Territorio <span>·</span> 09 × 09</h2></div><div class="board-weather"><span>☼</span><div><strong>Suelo húmedo</strong><small>Condiciones óptimas</small></div></div></div><div class="board-frame"><div class="board-coordinates top-coordinates">${Array.from({ length: BOARD_SIZE }, (_, i) => `<span>${String.fromCharCode(65 + i)}</span>`).join('')}</div><div class="board-with-numbers"><div class="board-coordinates side-coordinates">${Array.from({ length: BOARD_SIZE }, (_, i) => `<span>${i + 1}</span>`).join('')}</div><div class="game-board" role="grid" aria-label="Tablero de juego">${renderBoard(mySeat)}</div></div><div class="board-legend"><span><i class="legend-moss"></i> Tu micelio</span><span><i class="legend-coral"></i> Rival</span><span><i class="legend-attack"></i> Atacable · 3 esporas</span><span><i class="legend-defend"></i> Bajo ataque · defiende por 2</span></div></div><div class="board-bottom"><div class="turn-marker"><span class="turn-icon">↗</span><span id="action-hint">${game.status === 'waiting' ? 'Comparte el código de sala con tu rival.' : 'Coloca junto a tu red, ataca el borde rival o defiende tu territorio.'}</span></div><span class="remaining-tag">${remaining} <span>puntos restantes</span></span></div></section></section><footer class="game-footer"><span>MICELIO <i>·</i> EL BOSQUE ESTÁ VIVO</span><span>EXPANDE. CONECTA. FLORECE.</span></footer><div id="toast" class="toast" role="status"></div>${game.status === 'finished' ? `<section class="finish-overlay" role="dialog" aria-modal="true" aria-labelledby="finish-title"><div class="finish-card"><span class="finish-sigil">${Number(game.winner) === mySeat ? '✳' : '✣'}</span><span class="finish-kicker">EL CLARO YA TIENE DUEÑO</span><h2 id="finish-title">${finishTitle}</h2><p>${finishDescription}</p><div class="finish-score"><div><small>${escapeHtml(me?.name || 'Tú')}</small><strong>${myScore}</strong></div><span>—</span><div><small>${escapeHtml(opponent?.name || 'Rival')}</small><strong>${opponentScore}</strong></div></div><button id="finish-home" class="primary-button">Volver al menú <span>↗</span></button></div></section>` : ''}</main>`

  const legend = document.querySelector('.board-legend')
  if (legend) {
    legend.innerHTML = '<span><i class="legend-base">🍄</i> Hongo: inicio de colonia</span><span><i class="legend-moss"></i> Tu micelio: red conectada</span><span><i class="legend-coral"></i> Micelio rival</span><span><i class="legend-nutrient">✦</i> Nutriente: +2 al colonizar · +1/ciclo</span>'
      legend.insertAdjacentHTML('afterend', '<div class="action-guide" aria-label="Acciones y costes"><div><b class="guide-expand">＋ 1</b><span><strong>Expandir</strong><small>Casilla vacía junto a tu red</small></span></div><div><b class="guide-attack">⚔ 3</b><span><strong>Atacar</strong><small>Zona disputada; invade el hongo para ganar</small></span></div><div><b class="guide-defend">🛡 2</b><span><strong>Defender</strong><small>Protege la casilla antes de 0</small></span></div></div>')
    document.querySelector('.action-guide')?.insertAdjacentHTML('afterend', renderInvasionStatus(mySeat))
  }
  const intro = document.querySelector('.game-intro')
  if (intro) intro.textContent = `Gana con ${WIN_SCORE} territorios y ${NUTRIENT_WIN_REQUIRED}/${nutrientCells.size} zonas de nutrientes (${NUTRIENT_WIN_PERCENT}%), o infectando el hongo rival. La casilla invadida se marca en rojo: defiéndela por 2 esporas antes de que llegue a 0.${game.mode === 'ai' ? ' La IA juega por su cuenta.' : ''}`
  const goalPanel = document.querySelector('.goal-panel')
  if (goalPanel) {
    goalPanel.insertAdjacentHTML('beforeend', `<div class="nutrient-goal"><span>✦ ZONAS DE NUTRIENTES</span><strong>${myNutrients}/${NUTRIENT_WIN_REQUIRED} controladas</strong><div class="nutrient-goal-track"><i style="width:${Math.min(100, myNutrients / NUTRIENT_WIN_REQUIRED * 100)}%"></i></div><small>${NUTRIENT_WIN_PERCENT}% del total para desbloquear la victoria territorial</small></div>`)
  }
  localizeApp(app)
  bindLanguageSelector()
  document.querySelector('#home-link').addEventListener('click', (event) => { event.preventDefault(); goHome() })
  document.querySelector('#leave-game').addEventListener('click', goHome)
  document.querySelector('#new-game').addEventListener('click', goHome)
  document.querySelector('#finish-home')?.addEventListener('click', goHome)
  document.querySelector('#copy-code').addEventListener('click', copyCode)
  document.querySelectorAll('.board-cell').forEach((cell) => cell.addEventListener('click', () => claimCell(Number(cell.dataset.x), Number(cell.dataset.y))))
  updateRealtimeBadge()
  updateClock()
}

function renderBoard(mySeat) {
  const board = game.board || {}
  const playing = game.status === 'playing'
  return Array.from({ length: BOARD_SIZE * BOARD_SIZE }, (_, index) => {
    const x = index % BOARD_SIZE
    const y = Math.floor(index / BOARD_SIZE)
    const key = `${x},${y}`
    const owner = board[key]
    const nutrient = nutrientCells.has(key)
    const baseSeat = key === '1,4' ? 1 : key === '7,4' ? 2 : null
    const invasion = game.invasions?.[key]
    const attackable = playing && owner && owner !== mySeat && !invasion && hasOwnedNeighbor(board, x, y, mySeat)
    const defendable = playing && owner === mySeat && Number(invasion?.attacker) !== mySeat && Boolean(invasion) 
    const invasionLaunched = Boolean(invasion) && Number(invasion.attacker) === mySeat
    const adjacent = playing && !owner && hasOwnedNeighbor(board, x, y, mySeat)
    const links = owner ? [[x, y - 1, 'north'], [x + 1, y, 'east'], [x, y + 1, 'south'], [x - 1, y, 'west']]
      .filter(([nx, ny]) => board[`${nx},${ny}`] === owner)
      .map(([, , direction]) => `<i class="link-${direction}"></i>`).join('') : ''
    const classes = ['board-cell', nutrient ? 'nutrient-cell nutrient-zone' : '', owner ? `owned-by-${owner}` : '', owner === mySeat ? 'my-cell' : '', adjacent || attackable || defendable ? 'expandable' : '', attackable ? 'attackable-cell contested-cell' : '', defendable ? 'under-attack-cell incoming-invasion' : '', invasionLaunched ? 'outgoing-invasion' : '', baseSeat ? 'base-cell' : '', baseSeat && (defendable || invasionLaunched) ? 'base-under-attack' : ''].filter(Boolean).join(' ')
    const content = baseSeat ? '<span class="base-mushroom" aria-hidden="true">🍄</span>'
      : owner ? `<span class="mycelium-links" aria-hidden="true">${links}</span>${nutrient ? '<span class="nutrient-mark">✦</span>' : '<span class="mycelium-node" aria-hidden="true"></span>'}`
        : nutrient ? '<span class="nutrient-mark">✦</span>' : ''
    const action = defendable ? '<span class="cell-action action-defend" aria-hidden="true">🛡2</span>' : attackable ? `<span class="cell-action action-attack" aria-hidden="true">${baseSeat ? '🍄⚔3' : '⚔3'}</span>` : adjacent ? '<span class="cell-action action-expand" aria-hidden="true">＋1</span>' : ''
    const countdown = invasion ? `<span class="invasion-countdown ${defendable ? 'countdown-incoming' : 'countdown-outgoing'}" data-expires="${Date.parse(invasion.expires_at)}"><b>${defendable ? '!' : '⚔'}</b><span class="invasion-clock">${invasionSeconds(invasion)}</span><small>s</small></span>` : ''
    const label = baseSeat && attackable ? `¡Hongo enemigo expuesto! Invadir por 3 esporas; si no lo defienden en 8 segundos, infectas el hongo y ganas` : baseSeat && defendable ? `¡Tu hongo está bajo ataque! Defiende por 2 esporas; quedan ${invasionSeconds(invasion)} segundos o perderás la partida` : baseSeat ? `${baseSeat === mySeat ? 'Tu hongo, inicio protegido de tu colonia' : 'Hongo rival, inicio de su colonia'}` : defendable ? `¡Te invaden! Defiende esta casilla por 2 esporas; quedan ${invasionSeconds(invasion)} segundos` : invasionLaunched ? `Has iniciado una invasión aquí; al rival le quedan ${invasionSeconds(invasion)} segundos para defender` : attackable ? 'Zona disputada: atacar por 3 esporas; el rival tiene 8 segundos para defender' : adjacent ? `Expandir tu micelio a esta casilla por 1 espora${nutrient ? ', reclamar el nutriente da 2 esporas extra' : ''}` : owner ? `${owner === mySeat ? 'Tu micelio, conectado a tu red' : 'Micelio rival'}, ${nutrient ? 'nutriente' : 'territorio'}` : `${nutrient ? 'Nutriente, al colonizar da 2 esporas' : 'Casilla vacía'}`
    const title = nutrient ? `${label} · +1 espora por ciclo mientras esté controlado · zona necesaria para la victoria` : adjacent ? 'Expandir · cuesta 1 espora' : attackable ? (baseSeat ? '¡Infectar hongo! · 3 esporas · defender en 8 s o perder' : 'Zona disputada · atacar cuesta 3 esporas · defender en 8 s') : defendable ? (baseSeat ? '¡DEFENDER EL HONGO! · 2 esporas · antes de 0' : 'Defender · cuesta 2 esporas · antes de 0') : label
    return `<button class="${classes}" data-x="${x}" data-y="${y}" role="gridcell" aria-label="${label}, columna ${String.fromCharCode(65 + x)}, fila ${y + 1}" title="${title}" ${(!adjacent && !attackable && !defendable) || busy ? 'disabled' : ''}>${content}${action}${countdown}</button>`
  }).join('')
}

function renderInvasionStatus(mySeat) {
  const invasions = Object.entries(game.invasions || {})
  const incoming = invasions.filter(([cell, invasion]) => Number(invasion.attacker) !== mySeat && Number(game.board?.[cell]) === mySeat)
  const active = incoming.length ? incoming : invasions.filter(([, invasion]) => Number(invasion.attacker) === mySeat)
  if (!active.length) return '<div class="invasion-status" id="invasion-status" hidden></div>'
  const [cell, invasion] = active.sort((a, b) => Date.parse(a[1].expires_at) - Date.parse(b[1].expires_at))[0]
  const isIncoming = incoming.length > 0
  const [x, y] = cell.split(',').map(Number)
  const coordinate = `${String.fromCharCode(65 + x)}${y + 1}`
  const myBase = mySeat === 1 ? '1,4' : '7,4'
  const enemyBase = mySeat === 1 ? '7,4' : '1,4'
  const isBase = isIncoming ? cell === myBase : cell === enemyBase
  const headline = isIncoming ? (isBase ? '¡TU HONGO ESTÁ BAJO ATAQUE!' : '¡TU MICELIO ESTÁ BAJO ATAQUE!') : (isBase ? '¡HONGO ENEMIGO INFECTADO!' : 'INVASIÓN EN CURSO')
  const detail = isIncoming
    ? isBase ? 'Defiéndelo por 2 esporas o perderás al llegar a 0.' : `Defiende ${coordinate} por 2 esporas antes de que termine el contador.`
    : isBase ? 'El rival puede defender su hongo por 2 esporas; si el contador llega a 0, ganas.' : `El rival puede defender ${coordinate} por 2 esporas antes de que termine el contador.`
  return `<div class="invasion-status ${isIncoming ? 'status-incoming' : 'status-outgoing'} ${isBase ? 'status-base' : ''}" id="invasion-status" role="status" aria-live="polite"><span class="invasion-status-icon">${isIncoming ? '!' : '⚔'}</span><span class="invasion-status-copy"><strong>${headline}</strong><small>${detail}${active.length > 1 ? ` · ${active.length} invasiones activas` : ''}</small></span><b class="invasion-status-clock" data-expires="${Date.parse(invasion.expires_at)}"><span class="invasion-clock">${invasionSeconds(invasion)}</span>s</b></div>`
}

function hasOwnedNeighbor(board, x, y, seat) {
  return [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]].some(([nx, ny]) => board[`${nx},${ny}`] === seat)
}

function getSpores(seat) {
  const elapsed = Math.max(0, (Date.now() - new Date(game.last_tick || Date.now()).getTime()) / 1000)
  return Math.min(10, Number(game.spores?.[seat] || 0) + Math.floor(elapsed / RESOURCE_INTERVAL) * getSporeIncome(seat))
}

function countOwnedNutrients(seat) {
  return Object.entries(game.board || {}).filter(([cell, owner]) => nutrientCells.has(cell) && Number(owner) === Number(seat)).length
}

function getSporeIncome(seat) {
  return 1 + countOwnedNutrients(seat)
}

function invasionSeconds(invasion) {
  return Math.max(0, Math.ceil((Date.parse(invasion?.expires_at) - Date.now()) / 1000))
}

async function claimCell(x, y) {
  const key = `${x},${y}`
  const owner = game.board[key]
  const seat = Number(roomSession.seat)
  const invasion = game.invasions?.[key]
  const isDefense = owner === seat && Number(invasion?.attacker) !== seat && Boolean(invasion)
  const isAttack = owner && owner !== seat && !invasion
  if (busy || game.status !== 'playing' || (owner && !isAttack && !isDefense) || (!isDefense && !hasOwnedNeighbor(game.board, x, y, seat))) return
  const cost = isAttack ? 3 : isDefense ? 2 : 1
  if (getSpores(seat) < cost) return showToast(isAttack ? 'Lanzar una invasión cuesta 3 esporas.' : isDefense ? 'Defender el micelio cuesta 2 esporas.' : 'Necesitas una espora para expandirte.')
  busy = true
  const hint = document.querySelector('#action-hint')
  if (hint) hint.textContent = translateText(isAttack && ['1,4', '7,4'].includes(key) ? '¡Hongo enemigo invadido! Si no lo defiende antes de 0, ganas.' : isAttack ? 'Zona disputada: el rival tiene 8 segundos para defenderse.' : isDefense ? '¡Defensa exitosa! El micelio invasor ha sido expulsado.' : 'El micelio está creciendo…')
  try {
    game = await rpc('micelio_claim_cell', { p_code: roomSession.code, p_key: roomSession.playerKey, p_x: x, p_y: y })
    renderGame()
  } catch (error) {
    showToast(error.message)
    await refreshGame()
  } finally {
    busy = false
    renderGame()
  }
}

function realtimeStatusLabel() {
  if (realtimeStatus === 'connected') return 'EN VIVO'
  if (realtimeStatus === 'error') return 'REINTENTANDO'
  return 'CONECTANDO'
}

function updateRealtimeBadge() {
  const badge = document.querySelector('#realtime-status')
  if (badge && game?.mode !== 'ai') badge.textContent = translateText(realtimeStatusLabel())
}

function setRealtimeStatus(status) {
  realtimeStatus = status
  updateRealtimeBadge()
}

// Realtime is the primary transport. The slow REST poll below is only a fallback.
function connectRealtime() {
  if (!supabaseUrl || !supabaseKey || !roomSession || !game) return
  window.clearTimeout(reconnectTimer)
  window.clearInterval(heartbeatTimer)
  const generation = ++socketGeneration
  const roomCode = roomSession.code
  setRealtimeStatus(reconnectAttempts ? 'error' : 'connecting')

  try {
    const wsUrl = `${supabaseUrl.replace(/^http/, 'ws')}/realtime/v1/websocket?apikey=${encodeURIComponent(supabaseKey)}&vsn=1.0.0`
    const socket = new WebSocket(wsUrl)
    realtimeSocket = socket
    socket.addEventListener('open', () => {
      if (generation !== socketGeneration) return socket.close()
      socket.send(JSON.stringify({
        topic: 'realtime:public:micelio_rooms',
        event: 'phx_join',
        payload: {
          config: {
            broadcast: { ack: false, self: false },
            presence: { key: '' },
            postgres_changes: [{ event: 'UPDATE', schema: 'public', table: 'micelio_rooms', filter: `code=eq.${roomCode}` }],
          },
          access_token: supabaseKey,
        },
        ref: '1',
        join_ref: '1',
      }))

      heartbeatTimer = window.setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(Date.now()), join_ref: null }))
        }
      }, 25000)
    })

    socket.addEventListener('message', (event) => {
      if (generation !== socketGeneration) return
      try {
        const message = JSON.parse(event.data)
        if (message.event === 'phx_reply' && message.payload?.status === 'ok') {
          reconnectAttempts = 0
          setRealtimeStatus('connected')
          refreshGame()
        } else if (message.event === 'phx_reply' && message.payload?.status === 'error') {
          console.warn('Supabase Realtime rechazó la suscripción:', message.payload.response)
          setRealtimeStatus('error')
          socket.close()
        } else if (message.event === 'postgres_changes') {
          refreshGame()
        }
      } catch (error) {
        console.warn('No se pudo interpretar un mensaje de Supabase Realtime.', error)
      }
    })

    socket.addEventListener('close', () => {
      if (generation !== socketGeneration) return
      window.clearInterval(heartbeatTimer)
      realtimeSocket = null
      setRealtimeStatus('error')
      refreshGame()
      reconnectAttempts += 1
      const delay = Math.min(30000, 1000 * (2 ** Math.min(reconnectAttempts - 1, 5)))
      reconnectTimer = window.setTimeout(() => {
        if (roomSession?.code === roomCode) connectRealtime()
      }, delay)
    })

    socket.addEventListener('error', () => {
      if (generation === socketGeneration) socket.close()
    })
  } catch (error) {
    console.error('No se pudo abrir la conexión Supabase Realtime.', error)
    setRealtimeStatus('error')
  }
}

function startRefresh() {
  window.clearInterval(refreshTimer)
  window.clearInterval(clockTimer)
  refreshTimer = window.setInterval(() => {
    if (realtimeStatus !== 'connected') refreshGame()
  }, 15000)
  clockTimer = window.setInterval(updateClock, 1000)
  refreshGame()
}

async function refreshGame() {
  if (!roomSession || refreshInFlight) return
  const requestedCode = roomSession.code
  refreshInFlight = true
  try {
    const state = await rpc('micelio_get_game', { p_code: requestedCode })
    if (!roomSession || roomSession.code !== requestedCode) return
    if (JSON.stringify(state) !== JSON.stringify(game)) { game = state; renderGame() }
    else updateClock()
  } catch { /* Keep the last confirmed board visible during brief network loss. */ }
  finally { refreshInFlight = false }
}

function updateClock() {
  if (!game || !roomSession) return
  const element = document.querySelector('#spore-count')
  if (element) element.textContent = getSpores(Number(roomSession.seat))
  const income = document.querySelector('#spore-income')
  if (income) income.textContent = translateText(`+${getSporeIncome(Number(roomSession.seat))} esporas cada ${RESOURCE_INTERVAL}s · ${countOwnedNutrients(Number(roomSession.seat))} nutrientes bajo tu control`)
  document.querySelectorAll('[data-expires]').forEach((timer) => {
    const clock = timer.querySelector('.invasion-clock')
    if (!clock) return
    const seconds = Math.max(0, Math.ceil((Number(timer.dataset.expires) - Date.now()) / 1000))
    clock.textContent = seconds
  })
  void requestAiTurn()
  void resolveExpiredInvasions()
}

async function requestAiTurn() {
  if (!roomSession || !game || game.mode !== 'ai' || game.status !== 'playing' || aiTickInFlight) return
  const dueAt = Date.parse(game.ai_next_move_at || '')
  if (!Number.isFinite(dueAt) || dueAt > Date.now()) return
  aiTickInFlight = true
  try {
    const state = await rpc('micelio_tick_ai', { p_code: roomSession.code, p_key: roomSession.playerKey })
    if (roomSession?.code !== state.code) return
    if (JSON.stringify(state) !== JSON.stringify(game)) {
      game = state
      renderGame()
    }
  } catch (error) {
    console.warn('No se pudo consultar el turno autónomo de la IA.', error)
  } finally {
    aiTickInFlight = false
  }
}

async function resolveExpiredInvasions() {
  if (!roomSession || !game || game.status !== 'playing' || resolveInvasionsInFlight) return
  const expired = Object.entries(game.invasions || {}).filter(([, invasion]) => Date.parse(invasion.expires_at) <= Date.now())
  if (!expired.length || Date.now() - lastResolveAttempt < 2500) return
  resolveInvasionsInFlight = true
  lastResolveAttempt = Date.now()
  try {
    const state = await rpc('micelio_resolve_invasions', { p_code: roomSession.code })
    if (roomSession && roomSession.code === state.code) {
      game = state
      renderGame()
    }
  } catch (error) {
    console.error('No se pudo resolver el vencimiento de la invasión.', error)
  } finally {
    resolveInvasionsInFlight = false
  }
}

async function copyCode() {
  try { await navigator.clipboard.writeText(roomSession.code); showToast('Código copiado. ¡Invita a tu rival!') }
  catch { showToast(`Código de sala: ${roomSession.code}`) }
}

function bindLanguageSelector() {
  document.querySelector('#language-select')?.addEventListener('change', (event) => {
    setLanguage(event.target.value)
    if (game && roomSession) renderGame()
    else renderLanding()
  })
}

function goHome() {
  socketGeneration += 1
  window.clearTimeout(reconnectTimer)
  window.clearInterval(heartbeatTimer)
  realtimeSocket?.close()
  realtimeSocket = null
  window.clearInterval(refreshTimer)
  window.clearInterval(clockTimer)
  localStorage.removeItem(ROOM_STORAGE)
  roomSession = null
  game = null
  renderLanding()
}

async function withBusy(selector, action) {
  const button = document.querySelector(selector)
  button.disabled = true
  button.classList.add('loading')
  try { await action() }
  catch (error) { showToast(error.message) }
  finally {
    const currentButton = document.querySelector(selector)
    if (currentButton) { currentButton.disabled = false; currentButton.classList.remove('loading') }
  }
}

function showToast(message) {
  const toast = document.querySelector('#toast')
  if (!toast) return
  toast.textContent = translateText(message)
  toast.classList.add('visible')
  window.clearTimeout(showToast.timeout)
  showToast.timeout = window.setTimeout(() => toast.classList.remove('visible'), 3200)
}

if (roomSession) resumeGame()
else renderLanding()
