import type { Request, Response } from "express";
import mongoose from "mongoose";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import VocabList from "../models/VocabList.js";
import Kanji from "../models/Kanji.js";
import StudyLog from "../models/StudyLog.js";
import { asyncHandler } from "../middleware/errorHandler.js";
import { NotFoundError, ValidationError, UnauthorizedError } from "../utils/errors.js";
import { AuthenticatedRequest } from "../middleware/authMiddleware.js";
import { syncVocabListToPinecone, deleteVocabListFromPinecone } from "../utils/ragSync.js";
import { upsertSharedVocabBatch } from "../utils/sharedVocabService.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// =========================================================================
// 📦 1. ĐỊNH NGHĨA CÁC INTERFACES (Gom lên đầu trang, chuẩn hóa examples[])
// =========================================================================
interface WordItem {
  term: string;
  def: string;
  _id?: string;
}

interface VocabRequestBody {
  title: string;
  list: WordItem[];
}

interface GrammarPointItem {
  title: string;
  formula: string;
  meaning: string;
  examples: string[]; // 🚀 ĐÃ ĐỒNG BỘ: Chuyển sang mảng chuỗi để chứa nhiều ví dụ mẫu
  topicName?: string;
}

interface AddGrammarReqBody {
  topicName: string;
  grammarPoints: GrammarPointItem[];
}

// =========================================================================
// 🍃 2. CÁC HÀM XỬ LÝ TỪ VỰNG (VOCABULARY CONTROLLERS)
// =========================================================================

// @desc    Lấy tất cả danh sách bài học thuộc về tài khoản hiện tại
// @route   GET /api/vocab/lists
export const getAllLists = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const authReq = req as AuthenticatedRequest;
  const userId = authReq.user?._id;
  
  // Mỗi tài khoản liên kết với các bộ bài học do chính tài khoản đó tạo
  const query = userId 
    ? { userId }
    : { $or: [{ userId: { $exists: false } }, { userId: null }] };

  const lists = await VocabList.find(query)
    .select("title createdAt words grammarPoints userId")
    .sort({ createdAt: -1 });
  res.json({ success: true, data: lists });
});

// @desc    Lấy chi tiết 1 bài học theo ID (Tự động ghi nhận log xem bài)
// @route   GET /api/vocab/list/:id
export const getListById = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const authReq = req as AuthenticatedRequest;
  const list = await VocabList.findById(req.params.id);
  if (!list) {
    throw new NotFoundError("Không tìm thấy bài học");
  }

  // Tự động ghi nhận log học tập nếu có user đăng nhập
  if (authReq.user) {
    try {
      await StudyLog.create({
        userId: authReq.user._id,
        vocabListId: list._id,
        action: "view"
      });
      console.log(`🌲 [StudyLog] Đã tự động ghi nhận user [${authReq.user.username}] xem bài [${list.title}]`);
    } catch (logError: any) {
      console.error("⚠️ Lỗi tự động ghi log học tập:", logError.message);
    }
  }

  res.json({ success: true, data: list });
});

// @desc    Ghi nhận log xem bài học thủ công từ Frontend
// @route   POST /api/vocab/log-view
export const logView = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const authReq = req as AuthenticatedRequest;
  if (!authReq.user) {
    throw new UnauthorizedError("Sếp chưa đăng nhập!");
  }

  const { vocabListId } = req.body;
  if (!vocabListId) {
    throw new ValidationError("Thiếu thông tin ID bài học!");
  }

  if (!mongoose.Types.ObjectId.isValid(vocabListId)) {
    throw new ValidationError("ID bài học không hợp lệ!");
  }

  const targetList = await VocabList.findById(vocabListId);
  if (!targetList) {
    throw new NotFoundError("Không tìm thấy bài học tương ứng!");
  }

  const log = await StudyLog.create({
    userId: authReq.user._id,
    vocabListId: new mongoose.Types.ObjectId(vocabListId),
    action: "view",
  });

  console.log(`🌲 [StudyLog] Đã ghi nhận log thủ công user [${authReq.user.username}] xem bài [${targetList.title}]`);

  res.status(201).json({
    success: true,
    data: log,
  });
});

// Helper để chuẩn hóa danh sách từ vựng đầu vào (tương thích cả {term, def} và {word, meaning...})
const normalizeWordsList = (list: any[]): any[] => {
  if (!list || !Array.isArray(list)) return [];
  return list.map((item: any) => {
    // Nếu đã đúng định dạng {term, def} của DB
    if (item.term !== undefined && item.def !== undefined) {
      let extra: any = {};
      try {
        const trimmed = String(item.def).trim();
        if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
          extra = JSON.parse(trimmed);
        }
      } catch (e) {}

      return {
        term: String(item.term),
        def: typeof item.def === "object" ? JSON.stringify(item.def) : String(item.def),
        correctCount: item.correctCount !== undefined ? Number(item.correctCount) : 0,
        reading: item.reading || extra.reading,
        meaning: item.meaning || extra.meaning,
        type: item.type || extra.type,
        jlpt: item.jlpt || extra.jlpt,
        examples: item.examples || extra.examples,
        audio: item.audio || extra.audio,
        tags: item.tags || extra.tags,
        notes: item.notes || extra.notes,
        isPriority: item.isPriority !== undefined ? Boolean(item.isPriority) : false,
        priorityAddedAt: item.priorityAddedAt || (item.isPriority ? new Date() : undefined),
        topicTitle: item.topicTitle || extra.topicTitle,
        topicId: item.topicId || extra.topicId
      };
    }
    // Định dạng WordDetails từ frontend web/mobile mới
    if (item.word !== undefined) {
      const defObj = {
        reading: item.reading || item.word || "",
        meaning: item.meaning || "",
        type: item.type || "noun",
        jlpt: item.jlpt || "N5",
        examples: item.examples || [],
        audio: item.audio || "",
        tags: item.tags || [],
        notes: item.notes || "",
        topicTitle: item.topicTitle,
        topicId: item.topicId
      };
      return {
        term: String(item.word),
        def: JSON.stringify(defObj),
        correctCount: item.correctCount !== undefined ? Number(item.correctCount) : 0,
        reading: defObj.reading,
        meaning: defObj.meaning,
        type: defObj.type,
        jlpt: defObj.jlpt,
        examples: defObj.examples,
        audio: defObj.audio,
        tags: defObj.tags,
        notes: defObj.notes,
        isPriority: item.isPriority !== undefined ? Boolean(item.isPriority) : false,
        priorityAddedAt: item.priorityAddedAt || (item.isPriority ? new Date() : undefined),
        topicTitle: item.topicTitle,
        topicId: item.topicId
      };
    }
    return null;
  }).filter((w: any) => w !== null && w.term);
};

// @desc    Lưu bài học mới (Nếu trùng tên bài cũ của user thì tự động gộp từ mới vào bài cũ)
// @route   POST /api/vocab/save
export const createList = asyncHandler(async (
  req: Request<{}, {}, VocabRequestBody>, 
  res: Response
): Promise<void> => {
  const authReq = req as AuthenticatedRequest;
  const userId = authReq.user?._id;
  const { title, list } = req.body;

  const trimmedTitle = typeof title === "string" ? title.trim() : "";
  if (!trimmedTitle || !list || !Array.isArray(list)) {
    throw new ValidationError("Thiếu tiêu đề hoặc danh sách từ vựng!");
  }

  const normalizedWords = normalizeWordsList(list);
  const escapedTitle = trimmedTitle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const ownerFilter = userId
    ? { userId }
    : { $or: [{ userId: { $exists: false } }, { userId: null }] };

  const existingList = await VocabList.findOne({
    ...ownerFilter,
    title: { $regex: new RegExp(`^${escapedTitle}$`, "i") },
  });

  if (existingList) {
    const existingMap = new Map<string, number>();
    (existingList.words as any[]).forEach((w, idx) => {
      if (w?.term) existingMap.set(String(w.term).trim(), idx);
    });

    let addedCount = 0;
    let updatedCount = 0;
    for (const newWord of normalizedWords) {
      const key = String(newWord.term).trim();
      if (existingMap.has(key)) {
        const idx = existingMap.get(key)!;
        (existingList.words as any[])[idx] = {
          ...(existingList.words as any[])[idx],
          ...newWord,
        };
        updatedCount++;
      } else {
        (existingList.words as any[]).push(newWord);
        addedCount++;
      }
    }

    await existingList.save();
    syncVocabListToPinecone(existingList._id.toString());
    upsertSharedVocabBatch(
      normalizedWords.map((w: any) => ({ word: w.term, pinyin: w.reading, meaning: w.meaning, level: existingList.title })),
      existingList.title
    );

    console.log(
      `📦 [VocabSave] Trùng tên bài "${trimmedTitle}" -> Đã gộp vào bài cũ (thêm ${addedCount}, cập nhật ${updatedCount})`
    );
    res.json({ success: true, merged: true, data: existingList });
    return;
  }

  console.log(`📦 [VocabSave] Lưu bộ mới "${trimmedTitle}" với ${normalizedWords.length} từ vựng (raw: ${list.length} items)`);

  const newList = new VocabList({
    title: trimmedTitle,
    words: normalizedWords,
    userId: userId
  });
  await newList.save();
  
  // Tự động đồng bộ Pinecone & Kho từ vựng tra cứu chung
  syncVocabListToPinecone(newList._id.toString());
  upsertSharedVocabBatch(
    normalizedWords.map((w: any) => ({ word: w.term, pinyin: w.reading, meaning: w.meaning, level: trimmedTitle })),
    trimmedTitle
  );

  res.json({ success: true, merged: false, data: newList });
});

// @desc    Lưu hoặc cập nhật bài "Cần ôn tập"
// @route   POST /api/vocab/save-review
export const saveReviewList = asyncHandler(async (
  req: Request<{}, {}, VocabRequestBody>, 
  res: Response
): Promise<void> => {
  const authReq = req as AuthenticatedRequest;
  const userId = authReq.user?._id;
  const { title, list } = req.body;
  
  let existing = await VocabList.findOne({ title: title, userId: userId });
  let targetId = "";

  const normalized = normalizeWordsList(list);

  if (existing) {
    const oldWords = (existing.words as any[]).map((w) => w.term);
    const newUniqueWords = normalized.filter((w) => !oldWords.includes(w.term));
    
    (existing.words as any[]).push(...newUniqueWords);
    await existing.save();
    targetId = existing._id.toString();
  } else {
    const newList = new VocabList({ title, words: normalized, userId: userId });
    await newList.save();
    targetId = newList._id.toString();
  }

  // Tự động đồng bộ Pinecone
  syncVocabListToPinecone(targetId);

  res.json({ success: true });
});

// @desc    Cập nhật bài học hiện có (Từ vựng)
// @route   PUT /api/vocab/update/:id
export const updateList = asyncHandler(async (
  req: Request<{ id: string }, {}, VocabRequestBody>, 
  res: Response
): Promise<void> => {
  const authReq = req as AuthenticatedRequest;
  const userId = authReq.user?._id;
  const { title, list } = req.body;

  const targetList = await VocabList.findById(req.params.id);
  if (!targetList) {
    throw new NotFoundError("Không tìm thấy bài học");
  }
  if (targetList.userId && targetList.userId.toString() !== userId?.toString()) {
    throw new UnauthorizedError("Bạn không có quyền chỉnh sửa bài học này");
  }

  const normalized = normalizeWordsList(list);
  targetList.title = title;
  targetList.words = normalized;
  await targetList.save();

  // Tự động cập nhật Pinecone & Kho từ vựng tra cứu chung
  syncVocabListToPinecone(targetList._id.toString());
  upsertSharedVocabBatch(
    normalized.map((w: any) => ({ word: w.term, pinyin: w.reading, meaning: w.meaning, level: title })),
    title
  );

  res.json({ success: true, data: targetList });
});

// @desc    Xóa bài học theo ID
// @route   DELETE /api/vocab/delete/:id
export const deleteList = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const authReq = req as AuthenticatedRequest;
  const userId = authReq.user?._id;

  const targetList = await VocabList.findById(req.params.id);
  if (!targetList) {
    throw new NotFoundError("Không tìm thấy bài học để xóa");
  }
  if (targetList.userId && targetList.userId.toString() !== userId?.toString()) {
    throw new UnauthorizedError("Bạn không có quyền xóa bài học này");
  }

  await VocabList.findByIdAndDelete(req.params.id);

  // Tự động xóa trên Pinecone
  deleteVocabListFromPinecone(String(req.params.id));

  res.json({ success: true, message: "Đã xóa bài học thành công" });
});

// =========================================================================
// 🔥 3. CÁC HÀM XỬ LÝ NGỮ PHÁP TỐI ƯU HÓA (GRAMMAR CONTROLLERS)
// =========================================================================

// @desc    Thêm mới hoặc cập nhật bài học chứa ngữ pháp (tránh trùng tiêu đề, hỗ trợ gộp không phân biệt hoa thường)
// @route   POST /api/vocab/add-grammar-upsert
export const addOrUpdateGrammar = asyncHandler(async (
  req: Request<{}, {}, AddGrammarReqBody>, 
  res: Response
): Promise<void> => {
  const { topicName, grammarPoints } = req.body;

  if (!topicName || !grammarPoints || grammarPoints.length === 0) {
    throw new ValidationError("Thiếu dữ liệu sếp ơi!");
  }

  const cleanTopicName = topicName.trim();

  // Chuẩn hóa grammarPoints để đảm bảo examples luôn là mảng chuỗi và topicName được điền đầy đủ
  const normalizedGrammarPoints = grammarPoints.map((gp: any) => ({
    title: String(gp.title || "").trim(),
    formula: String(gp.formula || "").trim(),
    meaning: String(gp.meaning || "").trim(),
    examples: Array.isArray(gp.examples)
      ? gp.examples.map((ex: any) => {
          if (typeof ex === "string") return ex;
          if (ex && typeof ex === "object") {
            return `${ex.jp || ex.cn || ""} : ${ex.vn || ""}`;
          }
          return String(ex);
        }).filter(Boolean)
      : [],
    topicName: gp.topicName || cleanTopicName
  })).filter((gp: any) => gp.title && gp.meaning);

  if (normalizedGrammarPoints.length === 0) {
    throw new ValidationError("Không có cấu trúc ngữ pháp hợp lệ (cần có tiêu đề và ý nghĩa).");
  }

  const authReq = req as AuthenticatedRequest;
  const userId = authReq.user?._id;
  const escapedTitle = cleanTopicName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // 1. Tìm xem bài học đã tồn tại của chính user đó chưa (không phân biệt hoa/thường)
  const ownerFilter = userId
    ? { userId }
    : { $or: [{ userId: { $exists: false } }, { userId: null }] };

  const existingList = await VocabList.findOne({
    ...ownerFilter,
    title: { $regex: new RegExp(`^${escapedTitle}$`, "i") },
  });

  if (existingList) {
    // TRƯỜNG HỢP 1: Tồn tại -> Gộp thông minh (chống trùng theo title)
    const currentPoints: any[] = Array.isArray(existingList.grammarPoints)
      ? [...existingList.grammarPoints]
      : [];
    const indexByTitle = new Map<string, number>();
    currentPoints.forEach((gp, idx) => {
      if (gp?.title) indexByTitle.set(String(gp.title).trim().toLowerCase(), idx);
    });

    let addedCount = 0;
    let updatedCount = 0;

    for (const gp of normalizedGrammarPoints) {
      const key = gp.title.toLowerCase();
      if (indexByTitle.has(key)) {
        const idx = indexByTitle.get(key)!;
        const prev = currentPoints[idx]?.toObject ? currentPoints[idx].toObject() : currentPoints[idx];
        const mergedExamples = Array.from(new Set([...(prev.examples || []), ...(gp.examples || [])]));
        currentPoints[idx] = {
          ...prev,
          formula: gp.formula || prev.formula || "",
          meaning: gp.meaning || prev.meaning || "",
          examples: mergedExamples,
          topicName: existingList.title,
        };
        updatedCount++;
      } else {
        currentPoints.push({ ...gp, topicName: existingList.title });
        indexByTitle.set(key, currentPoints.length - 1);
        addedCount++;
      }
    }

    existingList.grammarPoints = currentPoints as any;
    await existingList.save();

    // Tự động đồng bộ Pinecone
    syncVocabListToPinecone(existingList._id.toString());

    res.status(200).json({ 
      success: true, 
      topicId: existingList._id,
      topicTitle: existingList.title,
      addedCount,
      updatedCount,
      message: `Đã lưu ngữ pháp vào bài "${existingList.title}" (thêm ${addedCount}, cập nhật ${updatedCount})!` 
    });
  } else {
    // TRƯỜNG HỢP 2: Chưa tồn tại -> Tạo mới hoàn toàn gắn với userId
    const newList = new VocabList({
      title: cleanTopicName,
      grammarPoints: normalizedGrammarPoints,
      words: [],
      userId: userId || undefined
    });
    
    await newList.save();
    
    // Tự động đồng bộ Pinecone
    syncVocabListToPinecone(newList._id.toString());

    res.status(200).json({ 
      success: true, 
      topicId: newList._id,
      topicTitle: newList.title,
      addedCount: normalizedGrammarPoints.length,
      updatedCount: 0,
      message: `Đã tạo mới bài "${newList.title}" và lưu ${normalizedGrammarPoints.length} ngữ pháp!` 
    });
  }
});

// @desc    Cập nhật 1 cấu trúc ngữ pháp cụ thể bằng cách định vị cặp ID truyền vào
// @route   PUT /api/vocab/update-grammar/:topicId/:grammarId
export const updateSingleGrammar = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const topicId = req.params.topicId as string;
  const grammarId = req.params.grammarId as string;
  const { title, formula, meaning, examples, topicName } = req.body;

  //  CHẮN LỖI PARAMS: Ép kiểm tra xem 2 ID nhảy từ route sang có chuẩn cấu trúc Mongo hay không
  if (!mongoose.Types.ObjectId.isValid(topicId) || !mongoose.Types.ObjectId.isValid(grammarId)) {
    throw new ValidationError(`ID bài học hoặc ID ngữ pháp sai định dạng ObjectId sếp ơi! Nhận được: topicId=${topicId}, grammarId=${grammarId}`);
  }

  // Chuẩn hóa examples sang mảng chuỗi
  const normalizedExamples = Array.isArray(examples)
    ? examples.map((ex: any) => {
        if (typeof ex === "string") return ex;
        if (ex && typeof ex === "object") {
          return `${ex.jp || ""} : ${ex.vn || ""}`;
        }
        return String(ex);
      })
    : [];

  // Định vị chuẩn xác bài học lớn và vị trí index của object con trong mảng bằng toán tử "$"
  const result = await VocabList.findOneAndUpdate(
    { 
      _id: topicId, 
      "grammarPoints._id": grammarId 
    },
    {
      $set: {
        "grammarPoints.$.title": title,
        "grammarPoints.$.formula": formula,
        "grammarPoints.$.meaning": meaning,
        "grammarPoints.$.examples": normalizedExamples, // 🚀 ĐÃ FIX LOGIC MỚI: Lưu mảng chuỗi examples đồng bộ với FE
        "grammarPoints.$.topicName": topicName
      }
    },
    { new: true }
  );

  if (!result) {
    throw new NotFoundError("Không tìm thấy bài học hoặc cấu trúc ngữ pháp này để chỉnh sửa sếp ơi!");
  }

  // Tự động cập nhật Pinecone
  syncVocabListToPinecone(topicId);

  res.status(200).json({ 
    success: true, 
    message: "Cập nhật cấu trúc ngữ pháp và danh sách ví dụ thành công!", 
    data: result 
  });
});

// @desc    Xóa 1 cấu trúc ngữ pháp cụ thể ra khỏi mảng danh mục
// @route   DELETE /api/vocab/delete-grammar/:topicId/:grammarId
export const deleteSingleGrammar = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const topicId = req.params.topicId as string;
  const grammarId = req.params.grammarId as string;

  if (!mongoose.Types.ObjectId.isValid(topicId) || !mongoose.Types.ObjectId.isValid(grammarId)) {
    throw new ValidationError("ID truyền lên không đúng cấu trúc ObjectId hệ thống.");
  }

  const result = await VocabList.findByIdAndUpdate(
    topicId,
    { 
      $pull: { grammarPoints: { _id: grammarId } } 
    },
    { new: true } 
  );

  if (!result) {
    throw new NotFoundError("Không tìm thấy bài học để tiến hành xóa xương cấu trúc này sếp ơi!");
  }

  // Tự động cập nhật Pinecone
  syncVocabListToPinecone(topicId);

  res.status(200).json({ 
    success: true, 
    message: "Đã xóa cấu trúc ngữ pháp này thành công!", 
    data: result 
  });
});

// @desc    Bốc tổng kho ngữ pháp siêu nhẹ trả về trang luyện tập (Chặn đứng words)
// @route   GET /api/vocab/all-grammar-points
export const getAllGrammarPointsOnly = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const authReq = req as AuthenticatedRequest;
  const userId = authReq.user?._id;
  console.log(`📥 [API] Đang quét tổng kho ngữ pháp cho user [${userId || "Khách"}]...`);

  const query = userId 
    ? { userId } 
    : { $or: [{ userId: { $exists: false } }, { userId: null }] };

  const rawLists = await VocabList.find(query).select("title grammarPoints userId");
  const flattenedGrammars: any[] = [];

  rawLists.forEach((topic) => {
    if (topic.grammarPoints && Array.isArray(topic.grammarPoints)) {
      topic.grammarPoints.forEach((g: any) => {
        flattenedGrammars.push({
          _id: g._id,
          title: g.title,
          formula: g.formula,
          meaning: g.meaning,
          // 🚀 BẬT KHIÊN PHÒNG THỦ: Tránh crash App Frontend khi bốc trúng data cũ
          examples: g.examples && g.examples.length > 0 ? g.examples : (g.example ? [g.example] : []),
          belongingTopic: topic.title, 
          topicId: topic._id,          
        });
      });
    }
  });

  console.log(`🟢 [API] Đã đóng gói xong ${flattenedGrammars.length} cấu trúc ngữ pháp sạch sẽ.`);

  res.status(200).json({
    success: true,
    data: flattenedGrammars,
  });
});

// @desc    Lấy toàn bộ từ điển/kho từ vựng chung (Master Vocab JSON)
// @route   GET /api/vocab/master
export const getMasterVocab = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const masterPath = path.join(__dirname, "../data/vocab_master.json");
  if (!fs.existsSync(masterPath)) {
    throw new NotFoundError("Chưa khởi tạo kho từ vựng master JSON.");
  }
  const content = fs.readFileSync(masterPath, "utf-8");
  const parsed = JSON.parse(content);
  res.json({
    success: true,
    data: parsed,
  });
});

// =========================================================================
// ⭐ 3. CÁC HÀM XỬ LÝ DANH SÁCH ƯU TIÊN ÔN TẬP (PRIORITY REVIEW)
// =========================================================================

// Helper: Kiểm tra tiêu đề có phải là bài học chung chung / chưa phân loại không
const isGenericTopic = (title?: string) => {
  if (!title) return true;
  const t = String(title).trim();
  return (
    t === "" ||
    t === "Khác" ||
    t === "Trắc nghiệm" ||
    t === "Cần ôn tập" ||
    t === "Ưu Tiên Ôn Tập" ||
    t === "Khác/Tự do" ||
    t === "Chưa phân loại" ||
    t === "all"
  );
};

// Helper: Tự động dò tìm bài học gốc của từ vựng từ VocabList hoặc bảng Kanji
export async function resolveWordLesson(
  term: string,
  providedTopicTitle?: string,
  providedTopicId?: string,
  providedReading?: string,
  providedMeaning?: string
): Promise<{ topicTitle: string; topicId?: string; reading?: string; meaning?: string }> {
  const cleanTerm = String(term || "").trim();
  let resolvedTitle = providedTopicTitle ? String(providedTopicTitle).trim() : "";
  let resolvedId = providedTopicId;
  let resolvedReading = providedReading ? String(providedReading).trim() : "";
  let resolvedMeaning = providedMeaning ? String(providedMeaning).trim() : "";

  // 1. Nếu caller đã truyền một bài học cụ thể (vd "Bài 1", "HSK 2 - Bài 4", "Bộ Thủ"), ta giữ nguyên
  if (!isGenericTopic(resolvedTitle)) {
    return {
      topicTitle: resolvedTitle,
      topicId: resolvedId,
      reading: resolvedReading,
      meaning: resolvedMeaning,
    };
  }

  // 2. Tự động DÒ TỪ ĐÓ THUỘC BÀI NÀO trong bộ sưu tập VocabList (trừ danh sách "Cần ôn tập")
  try {
    const matchedList = await VocabList.findOne({
      title: { $ne: "Cần ôn tập" },
      "words.term": cleanTerm,
    }).select("title words");

    if (matchedList) {
      resolvedTitle = matchedList.title;
      resolvedId = (matchedList._id as any).toString();

      const foundWord = (matchedList.words as any[]).find(
        (w) => String(w.term || "").trim().toLowerCase() === cleanTerm.toLowerCase()
      );
      if (foundWord) {
        if (!resolvedReading) resolvedReading = foundWord.reading || foundWord.pinyin || "";
        if (!resolvedMeaning) {
          let m = foundWord.meaning || foundWord.def || "";
          if (typeof m === "string" && m.startsWith("{")) {
            try {
              const p = JSON.parse(m);
              m = p.meaning || p.def || m;
            } catch (e) {}
          }
          resolvedMeaning = String(m || "");
        }
      }

      return {
        topicTitle: resolvedTitle,
        topicId: resolvedId,
        reading: resolvedReading,
        meaning: resolvedMeaning,
      };
    }
  } catch (err) {
    // query error fallback
  }

  // 3. Nếu chưa thấy trong VocabList, dò tìm tiếp trong bảng Kanji (Chữ Hán & Từ ghép)
  try {
    const kanjiDoc = await Kanji.findOne({
      $or: [
        { character: cleanTerm },
        { "example_words.word": cleanTerm },
      ],
    }).select("character meaning pinyin vietnamese_reading lessonGroup example_words");

    if (kanjiDoc) {
      resolvedTitle = kanjiDoc.lessonGroup || "Kanji";
      if (!resolvedReading) {
        resolvedReading = kanjiDoc.pinyin || kanjiDoc.vietnamese_reading || "";
      }
      if (!resolvedMeaning) {
        resolvedMeaning = kanjiDoc.meaning || "";
      }

      // Nếu từ nằm trong danh sách example_words
      if (kanjiDoc.character !== cleanTerm && kanjiDoc.example_words?.length) {
        const ew = kanjiDoc.example_words.find((item: any) => item.word === cleanTerm);
        if (ew) {
          if (ew.reading) resolvedReading = ew.reading;
          if (ew.meaning) resolvedMeaning = ew.meaning;
        }
      }

      return {
        topicTitle: resolvedTitle,
        topicId: resolvedId,
        reading: resolvedReading,
        meaning: resolvedMeaning,
      };
    }
  } catch (err) {
    // kanji lookup fallback
  }

  // 4. Nếu không tìm thấy ở đâu thì mới fallback về "Khác"
  return {
    topicTitle: resolvedTitle && !isGenericTopic(resolvedTitle) ? resolvedTitle : "Khác",
    topicId: resolvedId,
    reading: resolvedReading,
    meaning: resolvedMeaning,
  };
}

// @desc    Thêm từ vào danh sách ưu tiên ôn tập (tự động dò bài học nếu chưa có)
// @route   POST /api/vocab/priority/add
export const addPriorityWord = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const authReq = req as AuthenticatedRequest;
  const userId = authReq.user?._id;
  const { term, word, reading, meaning, pinyin, def, topicTitle, topicId } = req.body;

  const targetTerm = String(term || word || "").trim();
  if (!targetTerm) {
    throw new ValidationError("Thiếu thông tin từ vựng cần ưu tiên!");
  }

  // Dò bài học gốc cho từ vựng này
  const resolved = await resolveWordLesson(targetTerm, topicTitle, topicId, reading || pinyin, meaning || def);
  const finalTopicTitle = resolved.topicTitle;
  const finalTopicId = resolved.topicId;
  const finalReading = resolved.reading || reading || pinyin || "";
  const finalMeaning = resolved.meaning || meaning || "";

  const query = userId 
    ? { title: "Cần ôn tập", userId }
    : { title: "Cần ôn tập", $or: [{ userId: { $exists: false } }, { userId: null }] };

  let reviewList = await VocabList.findOne(query);
  if (!reviewList) {
    reviewList = new VocabList({
      title: "Cần ôn tập",
      userId,
      words: []
    });
  }

  const defString = def ? (typeof def === "object" ? JSON.stringify(def) : String(def)) : JSON.stringify({
    reading: finalReading,
    meaning: finalMeaning,
  });

  const existingWordIdx = (reviewList.words as any[]).findIndex((w) => w.term === targetTerm);
  if (existingWordIdx >= 0) {
    const existingWord = reviewList.words[existingWordIdx] as any;
    existingWord.isPriority = true;
    existingWord.priorityAddedAt = new Date();

    // Cập nhật bài học nếu từ cũ chưa có bài hoặc bài mới cụ thể hơn
    if (!isGenericTopic(finalTopicTitle) || isGenericTopic(existingWord.topicTitle)) {
      existingWord.topicTitle = finalTopicTitle;
      if (finalTopicId) existingWord.topicId = finalTopicId;
    }
    if (finalReading && !existingWord.reading) existingWord.reading = finalReading;
    if (finalMeaning && !existingWord.meaning) existingWord.meaning = finalMeaning;
  } else {
    reviewList.words.unshift({
      term: targetTerm,
      def: defString,
      reading: finalReading,
      pinyin: finalReading,
      meaning: finalMeaning,
      correctCount: 0,
      isPriority: true,
      priorityAddedAt: new Date(),
      topicTitle: finalTopicTitle,
      topicId: finalTopicId || undefined,
    } as any);
  }

  await reviewList.save();
  res.json({
    success: true,
    isPriority: true,
    topicTitle: finalTopicTitle,
    message: `Đã đánh dấu ưu tiên từ "${targetTerm}" (${finalTopicTitle})`,
    data: { term: targetTerm, isPriority: true, topicTitle: finalTopicTitle }
  });
});

// @desc    Bật/Tắt trạng thái ưu tiên của 1 từ (tự động dò bài học khi bật ưu tiên)
// @route   POST /api/vocab/priority/toggle
export const togglePriorityWord = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const authReq = req as AuthenticatedRequest;
  const userId = authReq.user?._id;
  const { term, word, reading, meaning, pinyin, def, topicTitle, topicId } = req.body;

  const targetTerm = String(term || word || "").trim();
  if (!targetTerm) {
    throw new ValidationError("Thiếu thông tin từ vựng!");
  }

  // Dò bài học gốc cho từ vựng này
  const resolved = await resolveWordLesson(targetTerm, topicTitle, topicId, reading || pinyin, meaning || def);
  const finalTopicTitle = resolved.topicTitle;
  const finalTopicId = resolved.topicId;
  const finalReading = resolved.reading || reading || pinyin || "";
  const finalMeaning = resolved.meaning || meaning || "";

  const query = userId 
    ? { title: "Cần ôn tập", userId }
    : { title: "Cần ôn tập", $or: [{ userId: { $exists: false } }, { userId: null }] };

  let reviewList = await VocabList.findOne(query);
  if (!reviewList) {
    reviewList = new VocabList({
      title: "Cần ôn tập",
      userId,
      words: []
    });
  }

  const existingWordIdx = (reviewList.words as any[]).findIndex((w) => w.term === targetTerm);
  let newPriorityStatus = true;
  let wordTopicTitle = finalTopicTitle;

  if (existingWordIdx >= 0) {
    const existingWord = reviewList.words[existingWordIdx] as any;
    newPriorityStatus = !existingWord.isPriority;
    existingWord.isPriority = newPriorityStatus;

    if (newPriorityStatus) {
      existingWord.priorityAddedAt = new Date();
      // Nếu bật lại, tự động cập nhật bài học nếu bài cũ generic hoặc có bài cụ thể hơn
      if (!isGenericTopic(finalTopicTitle) || isGenericTopic(existingWord.topicTitle)) {
        existingWord.topicTitle = finalTopicTitle;
        if (finalTopicId) existingWord.topicId = finalTopicId;
      }
    }
    wordTopicTitle = existingWord.topicTitle || finalTopicTitle;
    if (finalReading && !existingWord.reading) existingWord.reading = finalReading;
    if (finalMeaning && !existingWord.meaning) existingWord.meaning = finalMeaning;
  } else {
    const defString = def ? (typeof def === "object" ? JSON.stringify(def) : String(def)) : JSON.stringify({
      reading: finalReading,
      meaning: finalMeaning,
    });

    reviewList.words.unshift({
      term: targetTerm,
      def: defString,
      reading: finalReading,
      pinyin: finalReading,
      meaning: finalMeaning,
      correctCount: 0,
      isPriority: true,
      priorityAddedAt: new Date(),
      topicTitle: finalTopicTitle,
      topicId: finalTopicId || undefined,
    } as any);
    newPriorityStatus = true;
    wordTopicTitle = finalTopicTitle;
  }

  await reviewList.save();
  res.json({
    success: true,
    isPriority: newPriorityStatus,
    term: targetTerm,
    topicTitle: wordTopicTitle,
    message: newPriorityStatus
      ? `Đã thêm "${targetTerm}" vào ưu tiên ôn tập (${wordTopicTitle})`
      : `Đã bỏ ưu tiên cho từ "${targetTerm}"`
  });
});

// @desc    Gỡ ưu tiên của 1 từ
// @route   POST /api/vocab/priority/remove
export const removePriorityWord = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const authReq = req as AuthenticatedRequest;
  const userId = authReq.user?._id;
  const { term, word } = req.body;
  const targetTerm = String(term || word || "").trim();

  if (!targetTerm) {
    throw new ValidationError("Thiếu thông tin từ vựng!");
  }

  const query = userId 
    ? { title: "Cần ôn tập", userId }
    : { title: "Cần ôn tập", $or: [{ userId: { $exists: false } }, { userId: null }] };

  const reviewList = await VocabList.findOne(query);
  if (reviewList) {
    const existingWord = (reviewList.words as any[]).find((w) => w.term === targetTerm);
    if (existingWord) {
      existingWord.isPriority = false;
      await reviewList.save();
    }
  }

  res.json({ success: true, isPriority: false, message: `Đã gỡ ưu tiên từ "${targetTerm}"` });
});

// @desc    Lấy toàn bộ từ trong danh sách ưu tiên ôn tập (kèm danh sách bài học gốc để lọc, tự động sửa bài học cho các từ cũ)
// @route   GET /api/vocab/priority/list
export const getPriorityWords = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const authReq = req as AuthenticatedRequest;
  const userId = authReq.user?._id;

  const query = userId 
    ? { title: "Cần ôn tập", userId }
    : { title: "Cần ôn tập", $or: [{ userId: { $exists: false } }, { userId: null }] };

  const reviewList = await VocabList.findOne(query);
  if (!reviewList || !reviewList.words) {
    res.json({ success: true, count: 0, words: [], topics: [] });
    return;
  }

  // Lọc các từ có isPriority === true
  const priorityWords = (reviewList.words as any[]).filter((w) => w.isPriority);

  // Tự động quét và vá bài học cho các từ ưu tiên đang bị gán "Khác" hoặc "Trắc nghiệm"
  let needSave = false;
  for (const w of priorityWords) {
    if (isGenericTopic(w.topicTitle)) {
      const fixed = await resolveWordLesson(w.term, undefined, undefined, w.reading, w.meaning);
      if (fixed.topicTitle && !isGenericTopic(fixed.topicTitle)) {
        w.topicTitle = fixed.topicTitle;
        if (fixed.topicId) w.topicId = fixed.topicId;
        if (fixed.reading && !w.reading) w.reading = fixed.reading;
        if (fixed.meaning && !w.meaning) w.meaning = fixed.meaning;
        needSave = true;
      }
    }
  }

  if (needSave) {
    await reviewList.save().catch(() => {});
  }
  
  // Tổng hợp danh sách các bài học gốc để user lọc theo từng bài
  const topicSet = new Set<string>();
  priorityWords.forEach((w) => {
    if (w.topicTitle) topicSet.add(w.topicTitle);
  });

  res.json({
    success: true,
    count: priorityWords.length,
    words: priorityWords,
    topics: Array.from(topicSet),
    listId: reviewList._id,
  });
});

// @desc    AI phân tích 1 hoặc nhiều từ (tiếng Trung hoặc tiếng Việt) -> Phồn Thể, Pinyin, Nghĩa, Ví dụ
// @route   POST /api/vocab/ai-analyze-words
export const aiAnalyzeWords = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const rawInput = String(req.body?.input || "").trim();
  if (!rawInput) {
    res.status(400).json({ success: false, error: "Vui lòng nhập ít nhất 1 từ tiếng Trung hoặc tiếng Việt." });
    return;
  }

  const { generateWithGeminiOrGroq } = await import("../utils/geminiClient.js");
  const prompt = `
Bạn là giáo viên tiếng Trung Phồn Thể (Đài Loan / TOCFL).
Người dùng nhập 1 hoặc nhiều từ/cụm từ (có thể là tiếng Trung Giản/Phồn thể hoặc tiếng Việt, cách nhau bởi xuống dòng, dấu phẩy hoặc chấm phẩy):
"""
${rawInput}
"""

Với MỖI từ/cụm từ người dùng nhập:
- Nếu là tiếng Việt: dịch sang từ tiếng Trung PHỒN THỂ tự nhiên hay dùng ở Đài Loan.
- Nếu là tiếng Trung: chuẩn hóa sang chữ PHỒN THỂ.
- Cung cấp ĐẦY ĐỦ:
  + "word": chữ Phồn Thể
  + "pinyin": có dấu thanh điệu chuẩn
  + "meaning": nghĩa tiếng Việt ngắn gọn, rõ
  + "tocfl": 1 trong ["TOCFL A1", "TOCFL A2", "TOCFL B1", "TOCFL B2", "TOCFL C1"]
  + "topic": 1 trong ["Từ nối", "Cá nhân & Gia đình", "Giao tiếp & Xã hội", "Đời sống hàng ngày", "Ẩm thực", "Mua sắm", "Nhà cửa & Môi trường", "Du lịch & Giao thông", "Giáo dục & Học tập", "Công việc", "Giải trí & Thể thao", "Sức khỏe & Y tế", "Tính chất & Chung"]
  + "examples": QUY TẮC BẮT BUỘC:
    1) MẶC ĐỊNH mỗi từ CHỈ TẠO ĐÚNG 1 VÍ DỤ duy nhất (mảng gồm 1 phần tử).
    2) CHỈ tạo 2-3 phần tử KHI VÀ CHỈ KHI từ đó thực sự có NHIỀU NGHĨA / NHIỀU CÁCH DÙNG KHÁC HẲN NHAU trong các ngữ cảnh khác nhau (ví dụ: 花 = 1. bông hoa / 2. tiêu tốn tiền, thời gian; 打 = 1. đánh / 2. gọi điện; 就 = 1. thì, liền / 2. đã sớm).
    3) TUYỆT ĐỐI KHÔNG tạo 2 ví dụ cho cùng 1 nghĩa giống nhau (ví dụ: 加薪 chỉ có nghĩa "tăng lương" -> CHỈ 1 ví dụ; 保險 chỉ có nghĩa "bảo hiểm" -> CHỈ 1 ví dụ).
    4) Mỗi phần tử trong "examples" gồm: "meaning" (nghĩa riêng của cách dùng đó), "cn" (câu ví dụ Phồn Thể), "vn" (dịch tiếng Việt). Không bao giờ để "examples" rỗng [].

TRẢ VỀ JSON THUẦN HỢP LỆ:
{
  "words": [
    {
      "word": "加薪",
      "pinyin": "jiāxīn",
      "meaning": "tăng lương",
      "tocfl": "TOCFL B1",
      "topic": "Công việc",
      "examples": [
        { "meaning": "tăng lương", "cn": "老闆今年幫大家加薪了。", "vn": "Ông chủ năm nay đã tăng lương cho mọi người." }
      ]
    },
    {
      "word": "花",
      "pinyin": "huā",
      "meaning": "bông hoa; tiêu tốn",
      "tocfl": "TOCFL A1",
      "topic": "Nhà cửa & Môi trường",
      "examples": [
        { "meaning": "bông hoa", "cn": "這朵花很漂亮。", "vn": "Bông hoa này rất đẹp." },
        { "meaning": "tiêu tốn (tiền, thời gian)", "cn": "這件事花了我很多時間。", "vn": "Việc này tốn của tôi rất nhiều thời gian." }
      ]
    }
  ]
}
Chỉ trả về JSON hợp lệ, không markdown.
`;

  const normMeaningKey = (s: string) =>
    s
      .toLowerCase()
      .normalize("NFC")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();

  const extractExamples = (raw: any, baseMeaning: string): { meaning: string; cn: string; vn: string }[] => {
    const arr = Array.isArray(raw?.examples)
      ? raw.examples
      : raw?.example
      ? [raw.example]
      : [];
    const cleanedList = arr
      .map((e: any) => ({
        meaning: String(e?.meaning || baseMeaning || "").trim(),
        cn: String(e?.cn || e?.zh || e?.chinese || "").trim(),
        vn: String(e?.vn || e?.vi || e?.vietnamese || "").trim(),
      }))
      .filter((e: any) => e.cn && e.vn);

    // Chặn tuyệt đối trường hợp AI vẫn trả nhiều ví dụ nhưng trùng nghĩa
    const deduped: { meaning: string; cn: string; vn: string }[] = [];
    const seenMeaning = new Set<string>();
    for (const ex of cleanedList) {
      const key = normMeaningKey(ex.meaning || baseMeaning);
      if (seenMeaning.has(key)) continue;
      seenMeaning.add(key);
      deduped.push(ex);
      if (deduped.length >= 3) break;
    }
    return deduped;
  };

  const aiText = await generateWithGeminiOrGroq(prompt, { json: true, temperature: 0.2 });
  const cleaned = aiText.replace(/```json/gi, "").replace(/```/g, "").trim();
  const parsed = JSON.parse(cleaned);
  const items: any[] = Array.isArray(parsed?.words)
    ? parsed.words
        .map((w: any) => {
          const baseMeaning = String(w?.meaning || "").trim();
          return {
            word: String(w?.word || "").trim(),
            pinyin: String(w?.pinyin || "").trim(),
            meaning: baseMeaning,
            tocfl: String(w?.tocfl || "TOCFL A2").trim(),
            topic: String(w?.topic || "Tính chất & Chung").trim(),
            examples: extractExamples(w, baseMeaning),
          };
        })
        .filter((w: any) => w.word && w.meaning)
    : [];

  // Nếu có bất kỳ từ nào bị AI bỏ sót ví dụ -> gọi bổ sung đúng 1 ví dụ
  const missingEx = items.filter((w) => w.examples.length === 0);
  if (missingEx.length > 0) {
    try {
      const fixPrompt = `Tạo đúng 1 câu ví dụ tiếng Trung Phồn Thể ngắn gọn, tự nhiên + dịch tiếng Việt cho TỪNG từ sau.
Trả về JSON dạng {"examples": {"từ": {"cn": "...", "vn": "..."}}} không markdown:
${missingEx.map((w) => `${w.word} (${w.meaning})`).join("\n")}`;
      const fixText = await generateWithGeminiOrGroq(fixPrompt, { json: true, temperature: 0.2 });
      const fixParsed = JSON.parse(fixText.replace(/```json/gi, "").replace(/```/g, "").trim());
      const map = fixParsed?.examples || fixParsed || {};
      for (const item of missingEx) {
        const hit = map[item.word];
        const cn = String(hit?.cn || hit?.zh || "").trim();
        const vn = String(hit?.vn || hit?.vi || "").trim();
        if (cn && vn) item.examples = [{ meaning: item.meaning, cn, vn }];
      }
    } catch {
      // ignore fallback error
    }
  }

  res.json({ success: true, data: items });
});
