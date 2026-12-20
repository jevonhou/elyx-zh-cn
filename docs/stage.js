(() => {
  const stage = document.getElementById("demo-stage");
  if (!stage) return;

  const panels = Array.from(stage.querySelectorAll("[data-scene-panel]"));
  const dots = Array.from(stage.querySelectorAll("[data-go-scene]"));
  const dotFills = dots.map((btn) => btn.querySelector(".dot-fill"));
  const playBtn = document.getElementById("stage-toggle-play");

  const winEl = document.getElementById("demo-window");
  const winTitle = document.getElementById("demo-win-title");
  const copyDot = document.getElementById("demo-copy-dot");
  const copyStatusText = document.getElementById("demo-copy-status-text");
  const btnLabel = document.getElementById("demo-btn-label");
  const btnGlobe = stage.querySelector(".btn-icon-globe");
  const btnOpen = stage.querySelector(".btn-icon-open");
  const stepName = document.getElementById("demo-step-name");
  const stepCount = document.getElementById("demo-step-count");
  const progressFill = document.getElementById("demo-progress-fill");
  const secDoneItems = document.getElementById("demo-sec-done");
  const winFoot = document.getElementById("demo-win-foot");

  const dictRows = Array.from(stage.querySelectorAll("#demo-dict-rows .dict-row"));
  const dictSlider = document.getElementById("demo-dict-slider");
  const safetyPoints = Array.from(stage.querySelectorAll("#demo-safety-points li"));

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const durations = [6200, 6600, 5000];
  const staticTimes = [5200, 5400, 2600];
  const applySteps = [
    ["准备独立副本", "1/5"],
    ["校验签名与规则", "2/5"],
    ["备份并汉化", "3/5"],
    ["校验并签名", "4/5"],
    ["保存中文副本", "5/5"],
  ];

  const params = new URLSearchParams(window.location.search);
  const rawScene = params.has("scene") ? Number(params.get("scene")) : NaN;
  const hasValidScene = Number.isInteger(rawScene) && rawScene >= 0 && rawScene < durations.length;
  const rawTime = params.has("t") ? Number(params.get("t")) : NaN;
  const hasValidTime = Number.isFinite(rawTime) && rawTime >= 0;

  let sceneIndex = hasValidScene ? rawScene : (reducedMotion.matches ? 1 : 0);
  let playing = !hasValidScene && !reducedMotion.matches;
  let showingStaticSnapshot = !playing && !hasValidTime;
  let elapsed = hasValidTime
    ? Math.min(rawTime, durations[sceneIndex] - 1)
    : (showingStaticSnapshot ? staticTimes[sceneIndex] : 0);
  let rafId = 0;
  let lastTs = 0;

  let lastRenderedScene = -1;
  let lastWinPhase = "";
  let lastStepIdx = -1;
  let lastDictActive = -2;
  let lastSafetyCount = -1;

  const syncPlayButton = () => {
    if (!playBtn) return;
    const pauseIcon = playBtn.querySelector(".icon-pause");
    const playIcon = playBtn.querySelector(".icon-play");
    if (pauseIcon) pauseIcon.toggleAttribute("hidden", !playing);
    if (playIcon) playIcon.toggleAttribute("hidden", playing);
    playBtn.setAttribute("aria-label", playing ? "暂停演示" : "播放演示");
  };

  const resetSceneCaches = () => {
    lastWinPhase = "";
    lastStepIdx = -1;
    lastDictActive = -2;
    lastSafetyCount = -1;
  };

  const renderScene0 = (t) => {
    if (!winEl || !winTitle || !copyStatusText || !btnLabel || !stepName || !stepCount || !progressFill || !winFoot) return;
    const phase = t < 650 ? "idle" : t < 1150 ? "aim" : t < 1420 ? "press" : t < 4450 ? "running" : "done";

    if (phase !== lastWinPhase) {
      lastWinPhase = phase;
      winEl.dataset.phase = phase;
      if (phase === "idle" || phase === "aim" || phase === "press") {
        winTitle.textContent = "准备生成中文版";
        copyStatusText.textContent = "尚未生成";
        if (copyDot) copyDot.classList.add("is-neutral");
        btnLabel.textContent = "生成中文版";
        if (btnGlobe) btnGlobe.toggleAttribute("hidden", false);
        if (btnOpen) btnOpen.toggleAttribute("hidden", true);
        if (secDoneItems) secDoneItems.toggleAttribute("hidden", true);
        winFoot.textContent = "官方原版保持不变，汉化将在独立副本中完成。";
        progressFill.style.transform = "scaleX(0.1000)";
      } else if (phase === "running") {
        winTitle.textContent = "准备生成中文版";
        copyStatusText.textContent = "尚未生成";
        if (copyDot) copyDot.classList.add("is-neutral");
        if (secDoneItems) secDoneItems.toggleAttribute("hidden", true);
        lastStepIdx = -1;
      } else {
        winTitle.textContent = "中文版已就绪";
        copyStatusText.textContent = "已就绪";
        if (copyDot) copyDot.classList.remove("is-neutral");
        btnLabel.textContent = "打开中文版";
        if (btnGlobe) btnGlobe.toggleAttribute("hidden", true);
        if (btnOpen) btnOpen.toggleAttribute("hidden", false);
        if (secDoneItems) secDoneItems.toggleAttribute("hidden", false);
      }
    }

    if (phase === "running") {
      const p = Math.min(0.999, (t - 1420) / (4450 - 1420));
      const idx = Math.min(applySteps.length - 1, Math.floor(p * applySteps.length));
      if (idx !== lastStepIdx) {
        lastStepIdx = idx;
        stepName.textContent = applySteps[idx][0];
        stepCount.textContent = applySteps[idx][1];
        const fraction = (idx + 0.5) / applySteps.length;
        progressFill.style.transform = `scaleX(${fraction.toFixed(4)})`;
      }
    }
  };

  const renderScene1 = (t) => {
    const active = showingStaticSnapshot
      ? dictRows.length - 1
      : (t < 420 ? -1 : Math.min(dictRows.length - 1, Math.floor((t - 420) / 780)));

    if (active === lastDictActive) return;
    lastDictActive = active;

    dictRows.forEach((row, idx) => {
      row.classList.toggle("is-done", idx <= active);
      row.classList.toggle("is-highlight", idx === active);
    });

    if (dictSlider) {
      dictSlider.classList.toggle("is-active", active >= 0);
      if (active >= 0) {
        dictSlider.style.transform = `translate3d(0, calc(${active} * (var(--row-h) + var(--row-gap))), 0)`;
      }
    }
  };

  const renderScene2 = (t) => {
    const count = showingStaticSnapshot
      ? safetyPoints.length
      : safetyPoints.reduce((acc, _, idx) => acc + (t >= 260 + idx * 520 ? 1 : 0), 0);

    if (count === lastSafetyCount) return;
    lastSafetyCount = count;

    safetyPoints.forEach((pt, idx) => {
      pt.classList.toggle("is-visible", idx < count);
    });
  };

  const syncSceneShell = () => {
    if (lastRenderedScene === sceneIndex) return;
    lastRenderedScene = sceneIndex;
    stage.dataset.scene = String(sceneIndex);

    panels.forEach((panel, idx) => {
      const active = idx === sceneIndex;
      panel.classList.toggle("is-active", active);
      panel.setAttribute("aria-hidden", String(!active));
    });

    dots.forEach((dot, idx) => {
      const active = idx === sceneIndex;
      dot.classList.toggle("is-active", active);
      dot.setAttribute("aria-pressed", String(active));
      const fill = dotFills[idx];
      if (!fill) return;
      if (idx < sceneIndex) {
        fill.style.transform = "scaleX(1)";
      } else if (idx > sceneIndex) {
        fill.style.transform = "scaleX(0)";
      }
    });
  };

  const applySceneFrame = () => {
    syncSceneShell();
    const activeFill = dotFills[sceneIndex];
    if (activeFill) {
      const ratio = showingStaticSnapshot ? 1 : Math.min(1, elapsed / durations[sceneIndex]);
      activeFill.style.transform = `scaleX(${ratio.toFixed(4)})`;
    }

    if (sceneIndex === 0) renderScene0(elapsed);
    if (sceneIndex === 1) renderScene1(elapsed);
    if (sceneIndex === 2) renderScene2(elapsed);
  };

  const tick = (ts) => {
    if (!playing) return;
    if (!lastTs) lastTs = ts;
    const dt = Math.min(80, ts - lastTs);
    lastTs = ts;
    elapsed += dt;

    if (elapsed >= durations[sceneIndex]) {
      elapsed = 0;
      sceneIndex = (sceneIndex + 1) % durations.length;
      resetSceneCaches();
    }

    applySceneFrame();
    rafId = window.requestAnimationFrame(tick);
  };

  const startLoop = () => {
    window.cancelAnimationFrame(rafId);
    lastTs = 0;
    if (playing) {
      rafId = window.requestAnimationFrame(tick);
    }
  };

  dots.forEach((dot) => {
    dot.addEventListener("click", () => {
      const next = Number(dot.getAttribute("data-go-scene"));
      if (!Number.isInteger(next) || next < 0 || next >= durations.length) return;
      sceneIndex = next;
      resetSceneCaches();
      if (playing) {
        showingStaticSnapshot = false;
        elapsed = 0;
      } else {
        showingStaticSnapshot = true;
        elapsed = staticTimes[next];
      }
      applySceneFrame();
      if (playing) startLoop();
    });
  });

  if (playBtn) {
    playBtn.addEventListener("click", () => {
      if (playing) {
        playing = false;
        window.cancelAnimationFrame(rafId);
      } else {
        if (showingStaticSnapshot || elapsed >= durations[sceneIndex] - 200) {
          elapsed = 0;
          resetSceneCaches();
        }
        showingStaticSnapshot = false;
        playing = true;
      }
      syncPlayButton();
      applySceneFrame();
      startLoop();
    });
  }

  reducedMotion.addEventListener("change", (event) => {
    if (event.matches) {
      playing = false;
      showingStaticSnapshot = true;
      elapsed = staticTimes[sceneIndex];
      window.cancelAnimationFrame(rafId);
      resetSceneCaches();
      syncPlayButton();
      applySceneFrame();
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      window.cancelAnimationFrame(rafId);
    } else if (playing) {
      startLoop();
    }
  });

  syncPlayButton();
  applySceneFrame();
  if (playing) startLoop();
})();
