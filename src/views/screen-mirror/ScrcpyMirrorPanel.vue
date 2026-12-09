<template>
  <section class="hyperfone-panel">
    <header class="hyperfone-tools">
      <div class="hyperfone-heading">
        <strong>HyperFone · scrcpy</strong>
        <small>{{ status }}</small>
      </div>
      <button v-if="!authorized" type="button" @click="connect">Connect</button>
      <template v-else>
        <button type="button" :class="{ selected: mode === 'portrait' }" @click="switchMode('portrait')">Portrait</button>
        <button type="button" :class="{ selected: mode === 'landscape' }" @click="switchMode('landscape')">Landscape</button>
        <button type="button" :class="{ selected: mode === 'virtual' }" @click="switchMode('virtual')">1920 × 1080 desktop</button>
        <button type="button" :class="{ selected: mode === 'auto' }" @click="switchMode('auto')">Auto-rotate</button>
        <button type="button" :disabled="!streaming" @click="send({ type: 'key', code: 3 })">Home</button>
        <button type="button" :disabled="!streaming" @click="send({ type: 'key', code: 187 })">Recent apps</button>
        <button type="button" :disabled="!streaming" @click="send({ type: 'key', code: 4 })">Back</button>
        <button type="button" @click="fullscreen">Fullscreen</button>
        <button type="button" @click="send({ type: 'stop' })">Stop</button>
      </template>
    </header>

    <div v-if="!authorized" class="hyperfone-auth">
      <p>scrcpy runs through the private HyperFone host bridge. Your A16 remains the real Android device.</p>
      <label for="hyperfone-access-token">HyperFone bridge access token</label>
      <input id="hyperfone-access-token" v-model="accessToken" type="password" autocomplete="off"
        placeholder="Paste the local bridge token" @keydown.enter="connect" />
      <p class="hyperfone-hint">The token is stored on the bridge host at <code>~/.config/HyperFone/access-token</code>. It is not sent to PlainApp's Android server.</p>
      <p v-if="!webCodecsSupported" class="hyperfone-error">This browser does not support WebCodecs video decoding.</p>
    </div>

    <div ref="stage" class="hyperfone-stage" :class="{ 'hyperfone-stage--ready': streaming }">
      <canvas ref="canvas" class="hyperfone-canvas" tabindex="0"
        @pointerdown="pointerDown" @pointermove="pointerMove" @pointerup="pointerUp"
        @pointercancel="pointerUp" @lostpointercapture="pointerUp" @wheel.prevent="wheel"
        @keydown="keyDown" @contextmenu.prevent></canvas>
      <p v-if="!streaming" class="hyperfone-placeholder">Select a display mode to begin the scrcpy stream.</p>
    </div>
    <footer class="hyperfone-footer">
      <span>{{ width }} × {{ height }} · H.264 · scrcpy 5.0.1</span>
      <span v-if="error" class="hyperfone-error">{{ error }}</span>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { ref, onUnmounted } from 'vue'
import { ScreenMirrorVideoPipeline } from '@/lib/mirror-codec-video'
import { parseVideoPacket } from '@/lib/video-packet'

type Mode = 'portrait' | 'landscape' | 'auto' | 'virtual'
const canvas = ref<HTMLCanvasElement | null>(null)
const stage = ref<HTMLElement | null>(null)
const accessToken = ref('')
const authorized = ref(false)
const streaming = ref(false)
const status = ref('Disconnected')
const error = ref('')
const mode = ref<Mode | ''>('')
const width = ref(1080)
const height = ref(2340)
const webCodecsSupported = typeof VideoDecoder !== 'undefined'
let socket: WebSocket | null = null
let decoder: ScreenMirrorVideoPipeline | null = null
let activePointer: number | null = null
let lastTouch: {x: number, y: number} | null = null
let bridgeReady = false
let rendered = false
let requestedMode: Mode | '' = ''

function updateReady() {
  streaming.value = bridgeReady && rendered
  if (streaming.value) status.value = 'Streaming · ' + mode.value
}
function resetDecoder() {
  decoder?.close()
  decoder = null
  rendered = false
  streaming.value = false
}
function releasePointer() {
  if (activePointer === null) return
  const pointer = activePointer
  activePointer = null
  if (lastTouch) send({type:'touch',phase:'up',pointer:0,...lastTouch,width:width.value,height:height.value})
  lastTouch = null
  if (canvas.value?.hasPointerCapture(pointer)) canvas.value.releasePointerCapture(pointer)
}

function endpoint() {
  const stored = sessionStorage.getItem('hyperfone_bridge_url')
  if (stored) return stored
  if (window.location.protocol === 'https:') {
    return 'wss://' + window.location.host + '/__hyperfone/ws'
  }
  return 'ws://127.0.0.1:8783/ws'
}
function send(message: Record<string, unknown>) {
  if (!authorized.value || !socket || socket.readyState !== WebSocket.OPEN) return
  socket.send(JSON.stringify(message))
}
function cleanup() {
  releasePointer()
  if (socket) {
    const previous = socket
    socket = null
    previous.onclose = null
    previous.close()
  }
  resetDecoder()
  bridgeReady = false
  requestedMode = ''
  authorized.value = false
}
function connect() {
  if (!webCodecsSupported) { error.value = 'WebCodecs is unavailable'; return }
  if (accessToken.value.length < 32) { error.value = 'Enter the HyperFone bridge access token'; return }
  cleanup()
  error.value = ''
  status.value = 'Connecting to HyperFone'
  const connection = new WebSocket(endpoint())
  socket = connection
  connection.binaryType = 'arraybuffer'
  connection.onopen = () => connection.send(JSON.stringify({ type: 'auth', token: accessToken.value }))
  connection.onerror = () => { error.value = 'HyperFone bridge is unreachable or not authorized' }
  connection.onclose = () => {
    if (socket !== connection) return
    socket = null
    releasePointer()
    resetDecoder()
    bridgeReady = false
    requestedMode = ''
    authorized.value = false
    status.value = 'Disconnected'
  }
  connection.onmessage = (event: MessageEvent) => {
    if (socket !== connection) return
    if (event.data instanceof ArrayBuffer) {
      const packet = parseVideoPacket(new Uint8Array(event.data))
      if (packet && !packet.isAudio && !packet.isConfig) decoder?.decode(packet)
      return
    }
    let message: any
    try { message = JSON.parse(String(event.data)) } catch { return }
    if (message.type === 'status') {
      authorized.value = true
      bridgeReady = message.streaming === true
      if (message.mode !== 'stopped') mode.value = message.mode
      else if (!requestedMode) mode.value = ''
      if (message.width > 0 && message.height > 0) {
        width.value = message.width
        height.value = message.height
      }
      if (!bridgeReady) {
        releasePointer()
        streaming.value = false
      }
      if (bridgeReady && message.mode === requestedMode) requestedMode = ''
      status.value = bridgeReady ? 'Receiving · ' + mode.value : requestedMode ? 'Starting ' + requestedMode : 'Connected · choose a mode'
      updateReady()
    } else if (message.type === 'layout') {
      releasePointer()
      bridgeReady = false
      resetDecoder()
      width.value = message.width
      height.value = message.height
    } else if (message.type === 'config' && typeof message.annexB === 'string') {
      if (!decoder) {
        decoder = new ScreenMirrorVideoPipeline()
        if (canvas.value) decoder.attach(canvas.value)
        decoder.setOnFirstFrameRendered(() => {
          rendered = true
          updateReady()
        })
        decoder.setOnError(e => { error.value = 'Video decoder: ' + String(e) })
      }
      const bytes = Uint8Array.from(atob(message.annexB), c => c.charCodeAt(0))
      decoder.configure(bytes)
      decoder.requestIdr()
    } else if (message.type === 'error') {
      releasePointer()
      bridgeReady = false
      requestedMode = ''
      resetDecoder()
      error.value = String(message.message || 'HyperFone error')
      status.value = 'Bridge error'
    }
  }
}
function switchMode(next: Mode) {
  if (requestedMode || (mode.value === next && streaming.value)) return
  releasePointer()
  error.value = ''
  bridgeReady = false
  resetDecoder()
  requestedMode = next
  mode.value = next
  status.value = 'Starting ' + next
  send({type:'mode', value: next})
}
function coordinates(e: PointerEvent | WheelEvent) {
  const rect = canvas.value?.getBoundingClientRect()
  if (!rect || !rect.width || !rect.height) return null
  return {
    x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
    y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
  }
}
function pointerDown(e: PointerEvent) {
  if (!authorized.value || !streaming.value) return
  if (e.button === 2) { send({type:'key',code:4}); return }
  if (e.button === 1) { send({type:'key',code:3}); return }
  if (e.button !== 0 || activePointer !== null) return
  const p = coordinates(e)
  if (!p) return
  e.preventDefault()
  canvas.value?.focus({preventScroll:true})
  canvas.value?.setPointerCapture(e.pointerId)
  activePointer = e.pointerId
  lastTouch = p
  send({type:'touch',phase:'down',pointer:0,...p,width:width.value,height:height.value})
}
function pointerMove(e: PointerEvent) {
  if (e.pointerId !== activePointer) return
  e.preventDefault()
  const p = coordinates(e)
  if (!p) return
  lastTouch = p
  send({type:'touch',phase:'move',pointer:0,...p,width:width.value,height:height.value})
}
function pointerUp(e: PointerEvent) {
  if (e.pointerId !== activePointer) return
  if (e.type === 'pointerup') lastTouch = coordinates(e) ?? lastTouch
  releasePointer()
}
function wheel(e: WheelEvent) {
  const p = coordinates(e)
  if (p) send({type:'scroll',...p,deltaY:Math.max(-16,Math.min(16,-e.deltaY/12))})
}
function keyDown(e: KeyboardEvent) {
  if (!authorized.value || !streaming.value) return
  const map: Record<string, number> = {
    Escape:4, Backspace:67, Home:3, Enter:66,
    ArrowUp:19, ArrowDown:20, ArrowLeft:21, ArrowRight:22, Delete:112,
  }
  if (map[e.key]) { e.preventDefault();send({type:'key',code:map[e.key]});return }
  if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
    e.preventDefault()
    send({type:'text',value:e.key})
  }
}
async function fullscreen() {
  if (!stage.value) return
  if (document.fullscreenElement) await document.exitFullscreen()
  else await stage.value.requestFullscreen()
}
onUnmounted(cleanup)
</script>

<style scoped>
.hyperfone-panel {display:flex; flex-direction:column; width:100%; height:100%; min-height:0; gap:10px; color:var(--md-sys-color-on-surface)}
.hyperfone-tools {display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding:8px}
.hyperfone-heading {display:flex; flex-direction:column; margin-right:auto; gap:2px}
.hyperfone-heading small {opacity:.65}
.hyperfone-tools button {border:1px solid var(--md-sys-color-outline); background:transparent; color:inherit; border-radius:7px; padding:7px 10px; cursor:pointer}
.hyperfone-tools button.selected {background:var(--md-sys-color-primary-container); border-color:var(--md-sys-color-primary)}
.hyperfone-auth {padding:8px 16px}
.hyperfone-auth label {display:block; margin-bottom:6px}
.hyperfone-auth input {display:block; width:min(480px,100%); padding:9px; border-radius:6px; border:1px solid var(--md-sys-color-outline)}
.hyperfone-hint {font-size:.82rem; opacity:.68}
.hyperfone-stage {background:#090909; flex:1; min-height:0; min-width:0; display:flex; align-items:center; justify-content:center; position:relative; overflow:hidden}
.hyperfone-canvas {display:block; flex:none; user-select:none; max-width:100%; max-height:100%; width:auto; height:auto; touch-action:none; outline:none; cursor:crosshair}
.hyperfone-placeholder {position:absolute; pointer-events:none; opacity:.6}
.hyperfone-stage--ready .hyperfone-placeholder {display:none}
.hyperfone-footer {display:flex; align-items:center; justify-content:space-between; padding:3px 10px; font-size:.8rem; opacity:.75}
.hyperfone-error {color:#e57373}
</style>
