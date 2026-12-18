export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: "Не задан GEMINI_API_KEY в настройках Vercel" });
  }

  const model = process.env.GEMINI_MODEL || "gemini-4-hydrogen";
  const {
    message,
    history = [],
    facts = [],
    profile = "",
    tasks = [],
    extractMemory = false,
    mode = "chat"
  } = req.body || {};

  if (!message || !message.trim()) {
    return res.status(400).json({ error: "Пустое сообщение" });
  }

  const startedAt = Date.now();
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

  const openTasks = tasks.filter((t) => !t.done).map((t) => `- ${t.text}`).join("\n");

  const modeHints = {
    briefing:
      "Сделай короткую бодрую утреннюю сводку: 1) главные свежие новости в IT/играх через поиск Google, 2) разбор незакрытых задач пользователя и с чего лучше начать.",
    idea:
      "Разбери идею пользователя жёстко и по делу: плюсы, риски, как монетизировать или улучшить, и 3 конкретных шага на сегодня.",
    search:
      "Обязательно используй поиск Google, проверь свежие факты и дай максимально точный ответ с конкретными цифрами и датами.",
    task:
      "Пользователь диктует задачу. Коротко подтверди, что записал её, и при необходимости предложи первый шаг.",
    chat:
      "Отвечай живо, чётко, без воды и на русском. Если нужны свежие факты — используй поиск Google."
  };

  const systemText = [
    "Ты персональный карманный ИИ-помощник «Мини-Клод v2.0».",
    modeHints[mode] || modeHints.chat,
    profile ? `\nПрофиль и стиль пользователя:\n${profile}` : "",
    `\nЗапомненные факты:\n${facts.length ? facts.map((f) => `- ${f}`).join("\n") : "- пока пусто"}`,
    `\nНезакрытые задачи:\n${openTasks || "- нет активных задач"}`,
    "\nЕсли пользователь явно просит записать задачу, дело или напоминание, в самом конце ответа добавь скрытый тег строго в формате: [[TASK: текст задачи]]."
  ].join("\n");

  const contents = [
    ...history.slice(-24).map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: String(m.content || "") }]
    })),
    { role: "user", parts: [{ text: message.trim() }] }
  ];

  try {
    const mainResp = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemText }] },
        contents,
        tools: [{ google_search: {} }]
      })
    });

    const data = await mainResp.json();
    if (!mainResp.ok) {
      return res.status(mainResp.status).json({
        error: data?.error?.message || `Ошибка Gemini API (${mainResp.status})`,
        rateLimited: mainResp.status === 429,
        latencyMs: Date.now() - startedAt
      });
    }

    const candidate = data.candidates?.[0];
    let reply =
      candidate?.content?.parts?.map((p) => p.text || "").join("").trim() ||
      "Не смог сформировать ответ.";

    // Вытаскиваем задачи из тегов [[TASK: ...]]
    const extractedTasks = [];
    reply = reply.replace(/\[\[TASK:\s*(.+?)\]\]/gi, (_, taskText) => {
      if (taskText.trim()) extractedTasks.push(taskText.trim());
      return "";
    }).trim();

    // Источники Google Search
    const sources = (candidate?.groundingMetadata?.groundingChunks || [])
      .map((c) => c.web)
      .filter((w) => w && w.uri)
      .slice(0, 4)
      .map((w) => ({ title: w.title || w.uri, url: w.uri }));

    // Троттлинговое авто-извлечение фактов (не на каждом сообщении)
    let newFacts = [];
    if (extractMemory) {
      try {
        const recentText = history
          .slice(-6)
          .map((m) => `${m.role === "user" ? "Юзер" : "Бот"}: ${m.content}`)
          .concat(`Юзер: ${message}`)
          .join("\n");

        const memResp = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [
              {
                role: "user",
                parts: [
                  {
                    text:
                      "Вытащи ТОЛЬКО НОВЫЕ постоянные факты о пользователе (имя, проекты, устройства, привычки, цели). " +
                      "Верни чистый JSON-массив строк на русском. Если нового нет — верни [].\n\n" +
                      `Уже известно: ${JSON.stringify(facts)}\n\n` +
                      `Недавний диалог:\n${recentText}`
                  }
                ]
              }
            ]
          })
        });
        if (memResp.ok) {
          const memData = await memResp.json();
          const raw = memData.candidates?.[0]?.content?.parts?.[0]?.text || "[]";
          const parsed = JSON.parse(raw.replace(/```json|```/g, "").trim());
          if (Array.isArray(parsed)) {
            newFacts = parsed.filter((x) => typeof x === "string" && x.trim().length > 2);
          }
        }
      } catch {
        // Не ломаем основной ответ при ошибке извлечения памяти
      }
    }

    return res.status(200).json({
      reply,
      sources,
      newFacts,
      extractedTasks,
      latencyMs: Date.now() - startedAt
    });
  } catch (err) {
    return res.status(500).json({
      error: err.message,
      latencyMs: Date.now() - startedAt
    });
  }
}
