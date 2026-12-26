/** Draws the table picture: dissolves between scenes, spreads lamplight from the bulb, and moves the leaf shadows. */
export interface Picture { source: TexImageSource, key: string, night: boolean, left: number, width: number }
export interface Frame { left: number, top: number, width: number, height: number }

export const IDLE_FRAME_MS = 42

const vertex = `attribute vec2 a; void main() { gl_Position = vec4(a, 0., 1.); }`
// `p` runs 0..1 across the picture and down from its top edge; the painted wall continues above it to -EXTRA.
const fragment = `precision highp float;
uniform sampler2D from, to; uniform vec4 frame, cropFrom, cropTo; uniform vec2 view, pointer, nights;
uniform float mixed, spread, time, gust, glow, single;
const float EXTRA = .45; const vec2 BULB = vec2(.49, .53);
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
vec3 look(sampler2D map, vec4 crop, vec2 p) {
  // Taller screens than the picture reflect the plain wall back and forth.
  float y = p.y > -EXTRA + .01 ? p.y : abs(mod(-p.y - .06, .76) - .38) - .44;
  return texture2D(map, vec2((p.x - crop.x) / crop.y, (y + EXTRA) / (1. + EXTRA))).rgb;
}
vec3 scene(sampler2D map, vec4 crop, vec2 p, float night) {
  float leaves = smoothstep(.655, .70, p.x) * smoothstep(.885, .84, p.x) * smoothstep(.10, .2, p.y) * smoothstep(.79, .7, p.y);
  vec2 sway = vec2(sin(time * .9 + p.y * 17.) + .6 * sin(time * 1.7 + p.x * 31. + p.y * 9.), .7 * sin(time * 1.1 + p.x * 23.));
  vec3 c = look(map, crop, p + sway * leaves * (.0011 + gust * .0035) * (1. - night));
  vec2 d = (p - pointer) * vec2(1., frame.w / frame.z);
  float warm = night * glow * exp(-dot(d, d) / .011);
  return c * (1. + warm * .15) + warm * vec3(.115, .055, .0);
}
void main() {
  vec2 px = vec2(gl_FragCoord.x, view.y - gl_FragCoord.y), p = (px - frame.xy) / frame.zw;
  vec3 b = scene(to, cropTo, p, nights.y);
  vec3 c = b;
  if (single < .5) {
    vec3 a = scene(from, cropFrom, p, nights.x);
    float reach = length((p - BULB) * vec2(1., frame.w / frame.z)), turned = nights.y - nights.x;
    float edge = spread * 1.5;
    float inside = turned == 0. ? mixed : turned > 0. ? smoothstep(edge, edge - .34, reach) : smoothstep(1.16 - edge, 1.5 - edge, reach);
    float ring = turned == 0. ? 0. : inside * (1. - inside) * exp(-reach * 2.4);
    c = mix(a, b, inside) + ring * vec3(.5, .3, .1);
  }
  gl_FragColor = vec4(c + (hash(px + fract(time) * 61.) - .5) * .022, 1.);
}`

export function createLight(canvas: HTMLCanvasElement, still: boolean) {
  const gl = canvas.getContext("webgl", { antialias: false, alpha: false, powerPreference: "low-power" })
  if (!gl) return
  const program = gl.createProgram()
  for (const [type, code] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type)!
    gl.shaderSource(shader, code)
    gl.compileShader(shader)
    gl.attachShader(program, shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return
  gl.useProgram(program)
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
  gl.enableVertexAttribArray(0)
  gl.bindAttribLocation(program, 0, "a")
  gl.vertexAttribPointer(gl.getAttribLocation(program, "a"), 2, gl.FLOAT, false, 0, 0)
  const at = (name: string) => gl.getUniformLocation(program, name)
  const uniforms = Object.fromEntries(["from", "to", "frame", "cropFrom", "cropTo", "view", "pointer", "nights", "mixed", "spread", "time", "gust", "glow", "single"].map(name => [name, at(name)]))

  // Pictures are 20 MB each once unpacked, so only the latest few stay on the graphics card.
  const textures = new Map<string, WebGLTexture>()
  function texture(picture: Picture) {
    let map = textures.get(picture.key)
    if (map) textures.delete(picture.key)
    else {
      map = gl!.createTexture()
      gl!.bindTexture(gl!.TEXTURE_2D, map)
      gl!.texImage2D(gl!.TEXTURE_2D, 0, gl!.RGB, gl!.RGB, gl!.UNSIGNED_BYTE, picture.source)
      for (const [name, value] of [[gl!.TEXTURE_WRAP_S, gl!.CLAMP_TO_EDGE], [gl!.TEXTURE_WRAP_T, gl!.CLAMP_TO_EDGE], [gl!.TEXTURE_MIN_FILTER, gl!.LINEAR]] as const)
        gl!.texParameteri(gl!.TEXTURE_2D, name, value)
    }
    textures.set(picture.key, map)
    const [oldest] = textures.keys()
    if (textures.size > 6 && oldest) {
      gl!.deleteTexture(textures.get(oldest)!)
      textures.delete(oldest)
    }
    return map
  }

  let from: Picture | undefined, to: Picture | undefined, frame: Frame | undefined
  let progress = 1, last = 0, request = 0, paused = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const pointer = { x: 0.5, y: 0.5, toX: 0.5, toY: 0.5, gust: 0, glow: 0, toGlow: 0 }

  function cancelScheduled() {
    if (request) {
      cancelAnimationFrame(request)
      request = 0
    }
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }

  function draw(now: number) {
    request = 0
    if (!from || !to || !frame) return
    const step = Math.min((now - last) / 1000, 0.05)
    last = now
    const turning = from.night !== to.night
    progress = still ? 1 : Math.min(1, progress + step / (turning ? 1.5 : 0.7))
    pointer.x += (pointer.toX - pointer.x) * Math.min(1, step * 6)
    pointer.y += (pointer.toY - pointer.y) * Math.min(1, step * 6)
    pointer.gust *= Math.exp(-step * 1.3)
    pointer.glow += (pointer.toGlow - pointer.glow) * Math.min(1, step * 4)
    const ratio = canvas.width / canvas.clientWidth
    const eased = progress * progress * (3 - 2 * progress)
    const single = from === to || (progress === 1 && !turning)
    gl!.viewport(0, 0, canvas.width, canvas.height)
    // Select the unit first: a new picture binds itself while it uploads.
    gl!.activeTexture(gl!.TEXTURE0)
    gl!.bindTexture(gl!.TEXTURE_2D, texture(to))
    gl!.uniform1i(uniforms.to!, 0)
    gl!.uniform4f(uniforms.cropTo!, to.left, to.width, 0, 0)
    if (single) {
      gl!.uniform1i(uniforms.from!, 0)
    } else {
      gl!.activeTexture(gl!.TEXTURE1)
      gl!.bindTexture(gl!.TEXTURE_2D, texture(from))
      gl!.uniform1i(uniforms.from!, 1)
      gl!.uniform4f(uniforms.cropFrom!, from.left, from.width, 0, 0)
    }
    gl!.uniform4f(uniforms.frame!, frame.left * ratio, frame.top * ratio, frame.width * ratio, frame.height * ratio)
    gl!.uniform2f(uniforms.view!, canvas.width, canvas.height)
    gl!.uniform2f(uniforms.pointer!, pointer.x, pointer.y)
    gl!.uniform2f(uniforms.nights!, Number(from.night), Number(to.night))
    gl!.uniform1f(uniforms.mixed!, eased)
    gl!.uniform1f(uniforms.spread!, eased)
    gl!.uniform1f(uniforms.time!, still ? 0 : (now / 1000) % 1000)
    gl!.uniform1f(uniforms.gust!, pointer.gust)
    gl!.uniform1f(uniforms.glow!, pointer.glow)
    gl!.uniform1f(uniforms.single!, single ? 1 : 0)
    gl!.drawArrays(gl!.TRIANGLES, 0, 3)
    if (progress === 1) from = to
    const settled = Math.abs(pointer.toGlow - pointer.glow) < 0.01 && Math.abs(pointer.toX - pointer.x) + Math.abs(pointer.toY - pointer.y) < 0.001
    if (!still) {
      if (progress < 1 || !settled || (!to.night && pointer.gust >= 0.01)) wake()
      else if (!to.night) wakeIdle()
    }
  }
  function wake() {
    if (paused) return
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
    if (!request) request = requestAnimationFrame(draw)
  }
  function wakeIdle() {
    if (paused || request || idleTimer !== undefined) return
    idleTimer = setTimeout(() => {
      idleTimer = undefined
      wake()
    }, IDLE_FRAME_MS)
  }

  return {
    show(next: Picture) {
      if (next.key === to?.key) return
      // Turning the lamp back mid-way runs the same light in reverse.
      if (next.key === from?.key && progress < 1) [from, to, progress] = [to, from, 1 - progress]
      else [from, to, progress] = [paused ? next : to ?? next, next, to && !paused ? 0 : 1]
      last = performance.now()
      wake()
    },
    resize(next: Frame) {
      frame = next
      const ratio = Math.min(devicePixelRatio, 2)
      canvas.width = Math.round(canvas.clientWidth * ratio)
      canvas.height = Math.round(canvas.clientHeight * ratio)
      wake()
    },
    point(x: number, y: number) {
      pointer.gust = Math.min(1, pointer.gust + Math.hypot(x - pointer.toX, y - pointer.toY) * 1.6)
      Object.assign(pointer, { toX: x, toY: y, toGlow: 1 })
      wake()
    },
    leave() {
      pointer.toGlow = 0
      wake()
    },
    pause(value: boolean) {
      paused = value
      if (paused) cancelScheduled()
      else {
        last = performance.now()
        wake()
      }
    },
    destroy() {
      paused = true
      cancelScheduled()
      gl.getExtension("WEBGL_lose_context")?.loseContext()
    },
  }
}
