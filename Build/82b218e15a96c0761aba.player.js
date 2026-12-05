(() => {
  "use strict";
  const el = id => document.getElementById(id);
  const build = JSON.parse(el("build").textContent);
  const canvas = el("unity-canvas"), status = el("status"), bar = el("progress");
  const start = el("start"), retry = el("retry"), cover = el("cover");
  const fullscreen = el("fullscreen"), player = el("player");
  const absolute = value => new URL(value, document.baseURI).href;
  const assets = new Map([build.data, build.code].map(a => [absolute(a.url), a]));
  const nativeFetch = window.fetch.bind(window);
  const total = Math.ceil((build.data.size + build.code.size) / 1000000);
  let failed = false;
  status.textContent = "Turn on sound for the story. First download about " + total + " MB.";
  function fail(reason) {
    if (failed) return;
    failed = true;
    console.error("Game could not continue", reason);
    cover.hidden = false;
    start.hidden = bar.hidden = true;
    retry.hidden = false;
    status.textContent = String(reason?.message || reason).replace(/<[^>]*>/g, " ").slice(0, 750);
    retry.focus();
  }
  retry.onclick = () => location.reload();
  if (document.fullscreenEnabled && player.requestFullscreen) {
    fullscreen.hidden = false;
    const label = fullscreen.querySelector("span");
    let notice;
    function syncFullscreen() {
      clearTimeout(notice);
      label.textContent = document.fullscreenElement ? "Exit full screen" : "Full screen";
      fullscreen.title = "";
    }
    function unavailable() {
      clearTimeout(notice);
      label.textContent = "Full screen unavailable";
      fullscreen.title = "This browser blocked full screen. Try opening the game in a desktop browser.";
      notice = setTimeout(syncFullscreen, 4500);
    }
    fullscreen.onclick = async () => {
      const entering = !document.fullscreenElement;
      clearTimeout(notice);
      // Embedded browsers can advertise fullscreen but ignore the request.
      notice = setTimeout(() => {
        if (Boolean(document.fullscreenElement) !== entering) unavailable();
        else syncFullscreen();
      }, 2500);
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else await player.requestFullscreen();
        if (cover.hidden) canvas.focus();
      } catch (error) { unavailable(); }
    };
    document.addEventListener("fullscreenchange", syncFullscreen);
    document.addEventListener("fullscreenerror", unavailable);
  }

  // Every part has its own immutable URL. Retry short, stale or damaged
  // responses from the network before handing any bytes to the decompressor.
  async function readPart(part, signal) {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await nativeFetch(absolute(part.url), {
          cache: attempt ? "reload" : "force-cache", signal
        });
        if (!response.ok) throw Error("HTTP " + response.status);
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length !== part.size) throw Error("Incomplete download");
        if (globalThis.crypto?.subtle) {
          const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
          const hex = Array.from(hash, b => b.toString(16).padStart(2, "0")).join("");
          if (hex !== part.sha) throw Error("Download checksum mismatch");
        }
        return bytes;
      } catch (error) {
        if (signal.aborted) throw error;
        if (attempt >= 2) throw Error("Could not download game data (" + error.message + "). Check the connection and try again.");
        await new Promise(resolve => setTimeout(resolve, 600 * (attempt + 1)));
      }
    }
  }

  // Keep two pieces in flight. Expose an ordered stream to Unity so the
  // browser never has to join the entire archive into another large Blob.
  function orderedParts(asset, signal) {
    let index = 0;
    const abort = new AbortController(), queue = [];
    const stop = () => abort.abort();
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, {once:true});
    function fill() {
      while (index < asset.parts.length && queue.length < 2) {
        queue.push(readPart(asset.parts[index++], abort.signal)
          .then(bytes => ({bytes}), error => ({error})));
      }
    }
    return new ReadableStream({
      async pull(controller) {
        fill();
        if (!queue.length) {
          signal?.removeEventListener("abort", stop);
          controller.close();
          return;
        }
        const item = await queue.shift();
        if (item.error) { stop(); controller.error(item.error); return; }
        controller.enqueue(item.bytes);
        fill();
      },
      cancel: stop
    });
  }

  // Only intercept these two content-addressed Unity URLs. Leave all
  // StreamingAssets, PlayerPrefs, other requests and the Unity loader intact.
  window.fetch = async function(resource, options) {
    const request = resource instanceof Request ? resource : null;
    const asset = assets.get(absolute(request ? request.url : resource));
    if (!asset) return nativeFetch(resource, options);
    try {
      const method = (options?.method || request?.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") return new Response(null, {status:405});
      const decode = typeof DecompressionStream !== "undefined";
      if (!decode && !asset.fallback) throw Error("Please use a current browser with gzip streaming support.");
      const length = decode ? asset.unpacked : asset.size;
      const headers = {
        "Content-Type": decode ? asset.mime : "application/octet-stream",
        "Content-Length": String(length),
        "Cache-Control": "public, max-age=31536000, immutable"
      };
      if (method === "HEAD") return new Response(null, {headers});
      let stream = orderedParts(asset, options?.signal || request?.signal);
      // A Unity gzip fallback build also accepts decoded bytes. On older
      // browsers pass the original marked gzip stream to Unity's own worker.
      if (decode) stream = stream.pipeThrough(new DecompressionStream("gzip"));
      const reader = stream.getReader();
      let count = 0;
      return new Response(new ReadableStream({
        async pull(controller) {
          try {
            const {done, value} = await reader.read();
            if (done) {
              if (count !== length) throw Error("The game archive was incomplete. Please try again.");
              controller.close();
            } else {
              count += value.length;
              controller.enqueue(value);
            }
          } catch (error) { controller.error(error); fail(error); }
        },
        cancel: reason => reader.cancel(reason)
      }), {headers});
    } catch (error) { fail(error); throw error; }
  };

  function progress(value) {
    if (failed) return;
    const percent = Math.round(Math.min(1, Math.max(0, value)) * 100);
    if (bar.value === percent && percent > 0) return;
    bar.value = percent;
    status.textContent = percent >= 90 ? "Opening the mansion…" : "Loading the game · " + percent + "%";
  }

  // The normal launcher never installs recording hooks. Recording is offered
  // only on the review URL and starts only after the separate opt-in click.
  let recording = null;
  if (location.hash === "#review") {
    const choice = el("review-choice"), record = el("record-start");
    choice.hidden = false;
    if (!canvas.captureStream || !window.MediaRecorder || !window.AudioContext) {
      record.disabled = true;
      record.textContent = "Local recording unavailable in this browser";
    }
    record.onclick = () => {
      try {
        recording = prepareRecorder();
        start.click();
      } catch (error) {
        record.disabled = true;
        status.textContent = "Recording unavailable. " + error.message + " You can still play normally.";
      }
    };
  }

  function prepareRecorder() {
    const label = el("record-status"), level = el("sound-level"), save = el("save-recording");
    const mimeType = ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus", "video/webm"]
      .find(t => MediaRecorder.isTypeSupported(t));
    if (!mimeType) throw Error("This browser cannot encode WebM.");
    // A stable audio track survives Unity scene changes and context replacement.
    // Unlock this local mix in the user's click and never request a device.
    const mix = new AudioContext(), dest = mix.createMediaStreamDestination();
    const analyser = mix.createAnalyser(), samples = new Float32Array(2048);
    analyser.fftSize = samples.length;
    analyser.connect(dest);
    mix.resume().catch(() => {});
    const proto = AudioNode.prototype, connect = proto.connect, disconnect = proto.disconnect;
    const buses = new Map(), parts = [];
    let recorder, video, timer, since = 0, bytes = 0, stopped = false, issue = "";
    el("hint").hidden = true;
    el("record-tools").hidden = false;
    label.textContent = "Recording armed · Waiting for the game";
    function bus(ctx) {
      if (!buses.has(ctx)) {
        const tap = ctx.createMediaStreamDestination();
        const source = mix.createMediaStreamSource(tap.stream);
        connect.call(source, analyser);
        buses.set(ctx, {tap, source});
      }
      return buses.get(ctx).tap;
    }
    function release() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      window.removeEventListener("beforeunload", warn);
      window.removeEventListener("pointerdown", resume);
      if (proto.connect === tappedConnect) proto.connect = connect;
      if (proto.disconnect === tappedDisconnect) proto.disconnect = disconnect;
      for (const {tap,source} of buses.values()) {
        disconnect.call(source);
        tap.stream.getTracks().forEach(track => track.stop());
      }
      buses.clear();
      video?.getTracks().forEach(track => track.stop());
      dest.stream.getTracks().forEach(track => track.stop());
      mix.close().catch(() => {});
      level.hidden = true;
    }
    function warn(event) {
      event.preventDefault();
      event.returnValue = "";
    }
    function resume() {
      if (mix.state === "suspended") mix.resume().catch(() => {});
      for (const ctx of buses.keys()) if (ctx.state === "suspended") ctx.resume().catch(() => {});
    }
    function update() {
      analyser.getFloatTimeDomainData(samples);
      let peak = 0;
      for (const s of samples) peak = Math.max(peak, Math.abs(s));
      const db = 20 * Math.log10(Math.max(peak, 0.000001));
      level.value = Math.max(0, Math.min(1, (db + 60) / 60));
      const t = Math.floor((performance.now() - since) / 1000);
      const sound = issue || (mix.state !== "running" || [...buses.keys()].some(ctx => ctx.state === "suspended")
        ? "Tap game to resume audio" : !buses.size ? "Waiting for game sound" : db < -60 ? "Quiet" : Math.round(db) + " dB");
      label.textContent = "● REC " + Math.floor(t/60) + ":" + String(t%60).padStart(2,"0") +
        " · " + sound + " · " + Math.round(bytes/1e6) + " MB";
    }
    function finish() {
      release();
      if (!parts.length) {
        label.textContent = "Recording failed · No video data received";
        save.disabled = true;
        return;
      }
      // Keep encoded Blob slices intact. Chrome can back them with disk storage.
      // Never copy the entire session into an ArrayBuffer or a base64 string.
      const blob = new Blob(parts, {type:"video/webm"});
      parts.length = 0;
      const href = URL.createObjectURL(blob);
      const name = "Mansion-" + new Date().toISOString().replace(/[:.]/g,"-") + ".webm";
      // Keep a real link available if the browser blocks automatic downloads.
      const download = document.createElement("a");
      download.href = href;
      download.download = name;
      download.textContent = "Download again";
      download.style.color = "#ffe3ae";
      download.style.flex = "none";
      label.textContent = (issue ? issue + " · " : "") + "Recording stopped · " + Math.round(blob.size/1e6) + " MB";
      save.replaceWith(download);
      download.click();
    }
    function begin() {
      if (recorder || stopped) return;
      try {
        video = canvas.captureStream(24);
        const stream = new MediaStream([...video.getVideoTracks(), ...dest.stream.getAudioTracks()]);
        recorder = new MediaRecorder(stream, {mimeType, videoBitsPerSecond:1800000, audioBitsPerSecond:128000});
        recorder.ondataavailable = e => { if (e.data.size) { parts.push(e.data); bytes += e.data.size; } };
        recorder.onerror = e => { issue = "Recorder interrupted"; console.error(e.error); };
        recorder.onstop = finish;
        save.onclick = () => {
          if (recorder.state === "inactive") return;
          save.disabled = true;
          clearInterval(timer);
          label.textContent = "Preparing the local video…";
          recorder.stop();
        };
        recorder.start(5000);
        since = performance.now();
        save.disabled = false;
        window.addEventListener("beforeunload", warn);
        timer = setInterval(update, 200);
        update();
      } catch (error) {
        release();
        label.textContent = "Recording unavailable · " + error.message;
      }
    }
    function tappedConnect(target, ...args) {
      const result = connect.call(this, target, ...args);
      if (this.context !== mix && target === this.context.destination && this.context.createMediaStreamDestination) {
        try {
          connect.call(this, bus(this.context), ...args);
          begin();
        } catch (error) { issue = "Audio tap unavailable"; console.warn(error); }
      }
      return result;
    }
    function tappedDisconnect(...args) {
      const result = disconnect.apply(this, args);
      if (args[0] === this.context.destination && buses.has(this.context)) {
        try { disconnect.call(this, buses.get(this.context).tap, ...args.slice(1)); } catch {}
      }
      return result;
    }
    proto.connect = tappedConnect;
    proto.disconnect = tappedDisconnect;
    window.addEventListener("pointerdown", resume);
    return {begin};
  }

  start.onclick = async () => {
    el('review-choice').hidden = true;
    start.hidden = true;
    bar.hidden = false;
    progress(0);
    try {
      if (location.protocol === "file:") throw Error("Open the hosted game over HTTP or HTTPS.");
      await new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = absolute(build.loader);
        script.onload = resolve;
        script.onerror = () => reject(Error("The game loader could not download. Check the connection and try again."));
        document.head.append(script);
      });
      window.unityInstance = await createUnityInstance(canvas, {
        companyName:build.companyName, productName:build.productName, productVersion:build.productVersion,
        dataUrl:absolute(build.data.url), codeUrl:absolute(build.code.url),
        frameworkUrl:absolute(build.frameworkUrl), streamingAssetsUrl:absolute("StreamingAssets"),
        devicePixelRatio:Math.min(window.devicePixelRatio || 1, 1.25),
        // Cache the compressed content-addressed files via HTTP. Avoid cloning
        // a second full decoded archive into CacheStorage during startup.
        cacheControl:url => assets.has(absolute(url)) ? "no-store" : (/\.bundle($|\?)/.test(url) ? "must-revalidate" : "no-store"),
        showBanner(message,type) {
          if (type === "error") fail(message);
          else console.warn(message);
        }
      },progress);
      if (failed) return;
      recording?.begin();
      cover.hidden = true;
      status.textContent = "Ready";
      el("hint").textContent = "Click or tap the game for sound and controls";
      canvas.addEventListener("pointerdown", () => {
        el("hint").textContent = "Click or tap to interact · Use the look control to turn";
      }, {once:true});
      canvas.focus();
    } catch (error) { fail(error); }
  };
})();
