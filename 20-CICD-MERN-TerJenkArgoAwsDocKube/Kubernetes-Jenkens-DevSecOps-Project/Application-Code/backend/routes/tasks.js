const Task = require("../models/task");
const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();

const MAX_TASK_LENGTH = 500;

// Only accept the fields we own; never pass req.body straight to Mongo (operator/NoSQL injection)
function parseTaskBody(body, { partial }) {
    const out = {};
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { error: "Request body must be a JSON object" };
    }
    if (body.task !== undefined) {
        if (typeof body.task !== "string" || body.task.trim() === "" || body.task.length > MAX_TASK_LENGTH) {
            return { error: `task must be a non-empty string up to ${MAX_TASK_LENGTH} characters` };
        }
        out.task = body.task.trim();
    } else if (!partial) {
        return { error: "task is required" };
    }
    if (body.completed !== undefined) {
        if (typeof body.completed !== "boolean") {
            return { error: "completed must be a boolean" };
        }
        out.completed = body.completed;
    }
    return { value: out };
}

function validId(req, res, next) {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ error: "Invalid task id" });
    }
    next();
}

function fail(res, error) {
    console.error(error);
    res.status(500).json({ error: "Internal server error" });
}

router.post("/", async (req, res) => {
    const { value, error } = parseTaskBody(req.body, { partial: false });
    if (error) return res.status(400).json({ error });
    try {
        const task = await new Task(value).save();
        res.status(201).json(task);
    } catch (err) {
        fail(res, err);
    }
});

router.get("/", async (req, res) => {
    try {
        // Bounded result set to avoid unbounded memory/response size
        const tasks = await Task.find().limit(1000).lean();
        res.json(tasks);
    } catch (err) {
        fail(res, err);
    }
});

router.put("/:id", validId, async (req, res) => {
    const { value, error } = parseTaskBody(req.body, { partial: true });
    if (error) return res.status(400).json({ error });
    try {
        const task = await Task.findOneAndUpdate({ _id: req.params.id }, { $set: value }, { new: true });
        if (!task) return res.status(404).json({ error: "Task not found" });
        res.json(task);
    } catch (err) {
        fail(res, err);
    }
});

router.delete("/:id", validId, async (req, res) => {
    try {
        const task = await Task.findByIdAndDelete(req.params.id);
        if (!task) return res.status(404).json({ error: "Task not found" });
        res.json(task);
    } catch (err) {
        fail(res, err);
    }
});

module.exports = router;
