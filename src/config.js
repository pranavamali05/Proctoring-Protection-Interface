const mongoose = require("mongoose");

const userSchema = new mongoose.Schema({
    name: { type: String, required: true },
    password: { type: String, required: true },
    role: { type: String, required: true },
    examStatus: { type: String, default: 'waiting' },
    warnings: { type: Number, default: 0 },
    assignedQuestion: { type: String, default: null } 
});

// THIS IS THE LINE THAT WAS MISSING! 
// It creates the model and exports it so server.js can use it.
const collection = new mongoose.model("users", userSchema);
module.exports = collection;