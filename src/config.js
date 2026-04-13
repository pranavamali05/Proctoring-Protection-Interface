const mongoose = require("mongoose");

const userSchema = new mongoose.Schema({
    name: { type: String, required: true },
    password: { type: String, required: true },
    role: { type: String, required: true },
    examStatus: { type: String, default: 'waiting' },
    warnings: { type: Number, default: 0 },
    assignedQuestion: { type: String, default: null } 
});


const collection = new mongoose.model("users", userSchema);
module.exports = collection;