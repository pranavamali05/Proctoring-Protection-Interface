const mongoose = require("mongoose");

const questionSchema = new mongoose.Schema({
    text: { type: String, required: true }
});

const Question = mongoose.model("questions", questionSchema);
module.exports = Question;