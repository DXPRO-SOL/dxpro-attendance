(() => {
  let stampListPromise;

  function escapeHtml(value) {
    return String(value || "").replace(
      /[&<>"']/g,
      (character) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[character],
    );
  }

  async function getStamps() {
    if (!stampListPromise) {
      stampListPromise = fetch("/api/chat/stamps")
        .then((response) => response.json())
        .then((result) => {
          if (!result.ok)
            throw new Error(result.error || "スタンプを取得できません");
          return result.stamps || [];
        })
        .catch((error) => {
          stampListPromise = null;
          throw error;
        });
    }
    return stampListPromise;
  }

  function applyCategory(picker, category) {
    picker
      .querySelectorAll("[data-daily-stamp-category-filter]")
      .forEach((tab) => {
        tab.classList.toggle(
          "active",
          tab.dataset.dailyStampCategoryFilter === category,
        );
      });
    picker.querySelectorAll("[data-stamp-category]").forEach((item) => {
      const hidden =
        category !== "all" && item.dataset.stampCategory !== category;
      item.hidden = hidden;
      item.style.display = hidden ? "none" : "flex";
    });
    picker.querySelectorAll("[data-stamp-scope-section]").forEach((section) => {
      section.hidden = !section.querySelector(
        "[data-stamp-category]:not([hidden])",
      );
    });
  }

  async function loadDailyStampPicker(picker) {
    if (!picker || picker.dataset.loaded === "true") return;
    const content = picker.querySelector("[data-daily-stamp-picker-content]");
    if (!content) return;
    let emojiCategories = [];
    try {
      emojiCategories = JSON.parse(picker.dataset.dailyEmojiCategories || "[]");
    } catch (error) {
      console.error(error);
    }
    const emojiPanels = emojiCategories
      .map((category) => {
        const buttons = category.items
          .map(
            (emoji) =>
              `<button type="button" class="daily-emoji-choice" data-daily-emoji-choice data-emoji="${escapeHtml(emoji)}" title="${escapeHtml(emoji)}">${escapeHtml(emoji)}</button>`,
          )
          .join("");
        return `<section class="daily-emoji-category" data-daily-emoji-category="${escapeHtml(category.id)}"><div class="daily-emoji-category-title">${escapeHtml(category.label)}</div><div class="daily-emoji-grid">${buttons}</div></section>`;
      })
      .join("");
    content.innerHTML = `<div class="daily-picker-tabs"><button type="button" class="daily-picker-tab active" data-daily-picker-tab="emoji">😊 絵文字</button><button type="button" class="daily-picker-tab" data-daily-picker-tab="stamp">🖼️ スタンプ</button></div><div class="daily-picker-panel" data-daily-picker-panel="emoji">${emojiPanels}</div><div class="daily-picker-panel" data-daily-picker-panel="stamp" hidden><div class="daily-stamp-tabs" data-daily-stamp-category-tabs></div><div data-daily-stamp-results>スタンプを読み込みます</div></div>`;
    picker.dataset.loaded = "true";
    picker.dataset.activeTab = "emoji";
  }

  async function loadDailyStamps(picker) {
    if (!picker || picker.dataset.stampsLoaded === "true") return;
    const results = picker.querySelector("[data-daily-stamp-results]");
    const tabsElement = picker.querySelector(
      "[data-daily-stamp-category-tabs]",
    );
    if (!results || !tabsElement) return;
    results.textContent = "読み込み中...";

    try {
      const stamps = await getStamps();
      if (!stamps.length) {
        results.textContent = "利用できるスタンプがありません";
        picker.dataset.stampsLoaded = "true";
        return;
      }

      const categories = [
        "all",
        ...new Set(stamps.map((stamp) => stamp.category || "その他")),
      ];
      tabsElement.innerHTML = categories
        .map(
          (category, index) =>
            `<button type="button" class="daily-stamp-tab${index === 0 ? " active" : ""}" data-daily-stamp-category-filter="${escapeHtml(category)}">${category === "all" ? "すべて" : escapeHtml(category)}</button>`,
        )
        .join("");

      results.innerHTML = [
        { scope: "team", label: "共有スタンプ" },
        { scope: "personal", label: "個人スタンプ" },
      ]
        .map(({ scope, label }) => {
          const scopedStamps = stamps.filter(
            (stamp) =>
              (stamp.scope === "personal" ? "personal" : "team") === scope,
          );
          if (!scopedStamps.length) return "";
          const items = scopedStamps
            .map((stamp) => {
              const category = stamp.category || "その他";
              return `<button type="button" class="daily-stamp-choice" data-daily-stamp-choice data-stamp-id="${escapeHtml(stamp._id)}" data-stamp-category="${escapeHtml(category)}" title="${escapeHtml(stamp.name)}"><img src="${escapeHtml(stamp.url)}" alt="${escapeHtml(stamp.name)}" loading="lazy"><span>${escapeHtml(stamp.name)}</span></button>`;
            })
            .join("");
          return `<section class="daily-stamp-scope" data-stamp-scope-section><div class="daily-stamp-scope-title">${label}</div><div class="daily-stamp-grid">${items}</div></section>`;
        })
        .join("");
      picker.dataset.stampsLoaded = "true";
      applyCategory(picker, "all");
    } catch (error) {
      results.textContent = "スタンプの読み込みに失敗しました";
      console.error(error);
    }
  }

  function closePickers() {
    document
      .querySelectorAll(".cr-picker.open, .stamp-picker.open")
      .forEach((picker) => {
        picker.classList.remove("open");
      });
  }

  async function sendReaction(stampId, reportId, commentId, sourceButton) {
    const endpoint = commentId
      ? `/hr/daily-report/${reportId}/comment/${commentId}/reaction`
      : `/hr/daily-report/${reportId}/reaction`;
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stampId }),
      });
      const result = await response.json();
      if (!result.ok) return;

      const area = commentId
        ? document.getElementById(`cr-${commentId}`)
        : document.getElementById(`cr-${reportId}`) ||
          document.getElementById(`stampArea-${reportId}`);
      if (!area) return;

      let button = [
        ...area.querySelectorAll("[data-daily-stamp-reaction]"),
      ].find((item) => item.dataset.stampId === String(stampId));
      if (result.count <= 0) {
        if (button) button.remove();
        return;
      }

      if (!button) {
        button = document.createElement("button");
        button.type = "button";
        button.className = commentId
          ? "c-stamp-btn"
          : area.id.startsWith("cr-")
            ? "cr-btn"
            : "stamp-btn";
        button.dataset.dailyStampReaction = "";
        button.dataset.stampId = String(stampId);
        button.dataset.reportId = reportId;
        if (commentId) button.dataset.commentId = commentId;
        const picker = area.querySelector("[data-daily-stamp-picker]");
        area.insertBefore(button, picker?.parentElement || picker || null);
      }

      const activeClass = button.classList.contains("cr-btn")
        ? "cr-on"
        : "stamp-on";
      button.classList.toggle(activeClass, !!result.reacted);
      button.title = [result.stampName, result.names]
        .filter(Boolean)
        .join(" · ");
      button.dataset.names = result.names || "";
      let image = button.querySelector("img");
      if (!image) {
        image = document.createElement("img");
        image.className = "daily-reaction-image";
        button.prepend(image);
      }
      image.src = result.stampUrl;
      image.alt = result.stampName || "スタンプ";
      image.title = result.stampName || "";
      let count = button.querySelector(".stamp-count, .cr-count");
      if (!count) {
        count = document.createElement("span");
        count.className =
          area.id.startsWith("cr-") && !commentId ? "cr-count" : "stamp-count";
        button.appendChild(count);
      }
      count.textContent = result.count;
      if (sourceButton) sourceButton.blur();
    } catch (error) {
      console.error(error);
    }
  }

  async function sendEmojiReaction(emoji, reportId, commentId, sourceButton) {
    const endpoint = commentId
      ? `/hr/daily-report/${reportId}/comment/${commentId}/reaction`
      : `/hr/daily-report/${reportId}/reaction`;
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ emoji }),
      });
      const result = await response.json();
      if (!result.ok) return;

      const area = commentId
        ? document.getElementById(`cr-${commentId}`)
        : document.getElementById(`cr-${reportId}`) ||
          document.getElementById(`stampArea-${reportId}`);
      if (!area) return;
      let button = [
        ...area.querySelectorAll("[data-daily-emoji-reaction]"),
      ].find((item) => item.dataset.emoji === emoji);
      if (result.count <= 0) {
        if (button) button.remove();
        return;
      }

      if (!button) {
        button = document.createElement("button");
        button.type = "button";
        button.className = commentId
          ? "c-stamp-btn"
          : area.id.startsWith("cr-")
            ? "cr-btn"
            : "stamp-btn";
        button.dataset.dailyEmojiReaction = "";
        button.dataset.emoji = emoji;
        button.dataset.reportId = reportId;
        if (commentId) button.dataset.commentId = commentId;
        const picker = area.querySelector("[data-daily-stamp-picker]");
        area.insertBefore(button, picker?.parentElement || picker || null);
      }

      const activeClass = button.classList.contains("cr-btn")
        ? "cr-on"
        : "stamp-on";
      button.classList.toggle(activeClass, !!result.reacted);
      button.title = result.names || emoji;
      button.dataset.names = result.names || "";
      let emojiElement = button.querySelector(".daily-reaction-emoji");
      if (!emojiElement) {
        emojiElement = document.createElement("span");
        emojiElement.className = "daily-reaction-emoji";
        button.prepend(emojiElement);
      }
      emojiElement.textContent = emoji;
      let count = button.querySelector(".stamp-count, .cr-count");
      if (!count) {
        count = document.createElement("span");
        count.className =
          area.id.startsWith("cr-") && !commentId ? "cr-count" : "stamp-count";
        button.appendChild(count);
      }
      count.textContent = result.count;
      if (sourceButton) sourceButton.blur();
    } catch (error) {
      console.error(error);
    }
  }

  window.loadDailyStampPicker = loadDailyStampPicker;

  document.addEventListener("click", (event) => {
    const pickerTab = event.target.closest("[data-daily-picker-tab]");
    if (pickerTab) {
      const picker = pickerTab.closest("[data-daily-stamp-picker]");
      if (!picker) return;
      const tab = pickerTab.dataset.dailyPickerTab;
      picker.dataset.activeTab = tab;
      picker.querySelectorAll("[data-daily-picker-tab]").forEach((item) => {
        item.classList.toggle("active", item === pickerTab);
      });
      picker.querySelectorAll("[data-daily-picker-panel]").forEach((panel) => {
        panel.hidden = panel.dataset.dailyPickerPanel !== tab;
      });
      if (tab === "stamp") loadDailyStamps(picker);
      return;
    }

    const categoryTab = event.target.closest(
      "[data-daily-stamp-category-filter]",
    );
    if (categoryTab) {
      const picker = categoryTab.closest("[data-daily-stamp-picker]");
      if (picker)
        applyCategory(picker, categoryTab.dataset.dailyStampCategoryFilter);
      return;
    }

    const emojiChoice = event.target.closest("[data-daily-emoji-choice]");
    if (emojiChoice) {
      const picker = emojiChoice.closest("[data-daily-stamp-picker]");
      if (!picker) return;
      closePickers();
      sendEmojiReaction(
        emojiChoice.dataset.emoji,
        picker.dataset.reportId,
        picker.dataset.commentId,
        emojiChoice,
      );
      return;
    }

    const choice = event.target.closest("[data-daily-stamp-choice]");
    if (choice) {
      const picker = choice.closest("[data-daily-stamp-picker]");
      if (!picker) return;
      closePickers();
      sendReaction(
        choice.dataset.stampId,
        picker.dataset.reportId,
        picker.dataset.commentId,
        choice,
      );
      return;
    }

    const reaction = event.target.closest("[data-daily-stamp-reaction]");
    if (reaction) {
      event.preventDefault();
      sendReaction(
        reaction.dataset.stampId,
        reaction.dataset.reportId,
        reaction.dataset.commentId,
        reaction,
      );
      return;
    }

    const emojiReaction = event.target.closest("[data-daily-emoji-reaction]");
    if (emojiReaction) {
      event.preventDefault();
      sendEmojiReaction(
        emojiReaction.dataset.emoji,
        emojiReaction.dataset.reportId,
        emojiReaction.dataset.commentId,
        emojiReaction,
      );
      return;
    }

    if (
      !event.target.closest(
        ".cr-picker, .stamp-picker, .cr-add, .stamp-add-btn, .c-stamp-add",
      )
    ) {
      closePickers();
    }
  });
})();
