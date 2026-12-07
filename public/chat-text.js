(function attachChatText(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.ChatText = api;
  }
})(globalThis, function createChatText() {
  function linkifyUrls(html) {
    return String(html ?? "").replace(
      /https?:\/\/[^\s<>"']+/gi,
      (candidate) => {
        const trailing =
          candidate.match(
            /[.,!?;:)\]}。、「」『』【】（）！？、，；：]+$/u,
          )?.[0] || "";
        const url = candidate.slice(0, candidate.length - trailing.length);
        if (!url) return candidate;
        return (
          '<a href="' +
          url +
          '" target="_blank" rel="noopener noreferrer">' +
          url +
          "</a>" +
          trailing
        );
      },
    );
  }

  return { linkifyUrls };
});
