import categoryModel from "../models/categoryModel.js";
import productModel from "../models/productModel.js";
import { uploadBufferToCloudinary, deleteFromCloudinaryByUrl } from "../config/cloudinary.js";

const uploadCategoryImage = async (file) =>
    (await uploadBufferToCloudinary(file.buffer, { folder: "fabnoor/categories" })).secure_url;

// Add Category
const addCategory = async (req, res) => {
    try {
        const { name, sequence } = req.body;
        if (!name) {
            return res.status(400).json({ success: false, message: "Category name is required" });
        }

        const existing = await categoryModel.findOne({ name: name.trim() });
        if (existing) {
            return res.status(400).json({ success: false, message: "Category already exists" });
        }

        let finalSequence = Number(sequence);
        if (!finalSequence) {
            const lastCategory = await categoryModel.findOne({}).sort({ sequence: -1 });
            finalSequence = lastCategory ? (lastCategory.sequence || 0) + 1 : 1;
        }

        const category = await categoryModel.create({ 
            name: name.trim(),
            sequence: finalSequence,
            image: req.file ? await uploadCategoryImage(req.file) : ""
        });
        res.json({ success: true, message: "Category added", category });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// List Categories
const listCategories = async (req, res) => {
    try {
        const categories = await categoryModel.find({}).sort({ sequence: 1, name: 1 });
        res.json({ success: true, categories });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Remove Category (soft delete)
const removeCategory = async (req, res) => {
    try {
        const { id } = req.body;
        const category = await categoryModel.findById(id);
        if (!category) {
            return res.status(404).json({ success: false, message: "Category not found" });
        }

        // Check if any products exist in this category
        const productCount = await productModel.countDocuments({ category: category.name });
        if (productCount > 0) {
            return res.status(400).json({ 
                success: false, 
                message: `Cannot delete category. There are ${productCount} products assigned to it.` 
            });
        }

        // Free up the unique `name` so a new category can reuse it while this one is trashed.
        category.originalName = category.originalName || category.name;
        category.name = `deleted_${Date.now()}_${category.name}`;
        await category.softDelete(req.user?._id);

        res.json({ success: true, message: "Category removed" });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Trash: list deleted categories (admin)
const listDeletedCategories = async (req, res) => {
    try {
        const categories = await categoryModel.find({ isDeleted: true }).sort({ deletedAt: -1 });
        res.json({ success: true, categories });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Trash: restore a category (admin)
const restoreCategory = async (req, res) => {
    try {
        const { id } = req.body;
        const category = await categoryModel.findOne({ _id: id, isDeleted: true });
        if (!category) {
            return res.status(404).json({ success: false, message: "Category not found in trash" });
        }

        const restoredName = category.originalName || category.name;
        const clash = await categoryModel.findOne({ name: restoredName, _id: { $ne: category._id } });
        if (clash) {
            return res.status(409).json({
                success: false,
                message: `Cannot restore: a category named "${restoredName}" already exists.`,
            });
        }

        category.name = restoredName;
        category.originalName = undefined;
        await category.restore();

        res.json({ success: true, message: "Category restored", category });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Trash: permanently delete a category (admin)
const permanentlyDeleteCategory = async (req, res) => {
    try {
        const { id } = req.body;
        const category = await categoryModel.findOne({ _id: id, isDeleted: true });
        if (!category) {
            return res.status(404).json({ success: false, message: "Category not found in trash" });
        }
        await category.deleteOne();
        await deleteFromCloudinaryByUrl(category.image);
        res.json({ success: true, message: "Category permanently deleted" });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Update Category
const updateCategory = async (req, res) => {
    try {
        const { id, name, sequence, removeImage } = req.body;
        if (!name) {
            return res.status(400).json({ success: false, message: "Name is required" });
        }

        const category = await categoryModel.findById(id);
        if (!category) {
            return res.status(404).json({ success: false, message: "Category not found" });
        }

        const updateData = { 
            name: name.trim(),
            sequence: sequence !== undefined ? Number(sequence) : category.sequence
        };
        
        if (req.file) updateData.image = await uploadCategoryImage(req.file);
        else if (removeImage === "true") updateData.image = "";

        await categoryModel.findByIdAndUpdate(id, updateData);

        // Delete the replaced photo only after the change is saved
        if (updateData.image !== undefined && category.image) {
            await deleteFromCloudinaryByUrl(category.image);
        }
        res.json({ success: true, message: "Category updated" });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Add Subcategory
const addSubCategory = async (req, res) => {
    try {
        const { categoryId, subCategoryName } = req.body;
        if (!subCategoryName) {
            return res.status(400).json({ success: false, message: "Subcategory name is required" });
        }

        const category = await categoryModel.findById(categoryId);
        if (!category) {
            return res.status(404).json({ success: false, message: "Category not found" });
        }

        if (category.subCategories.includes(subCategoryName.trim())) {
            return res.status(400).json({ success: false, message: "Subcategory already exists in this category" });
        }

        category.subCategories.push(subCategoryName.trim());
        await category.save();

        res.json({ success: true, message: "Subcategory added", category });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// Remove Subcategory
const removeSubCategory = async (req, res) => {
    try {
        const { categoryId, subCategoryName } = req.body;
        const category = await categoryModel.findById(categoryId);
        if (!category) {
            return res.status(404).json({ success: false, message: "Category not found" });
        }

        // Check if any products exist in this subcategory under this category
        const productCount = await productModel.countDocuments({ 
            category: category.name, 
            subCategory: subCategoryName 
        });

        if (productCount > 0) {
            return res.status(400).json({ 
                success: false, 
                message: `Cannot delete subcategory. There are ${productCount} products assigned to it.` 
            });
        }

        category.subCategories = category.subCategories.filter(s => s !== subCategoryName);
        await category.save();

        res.json({ success: true, message: "Subcategory removed", category });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, message: error.message });
    }
};

export {
    addCategory,
    listCategories,
    removeCategory,
    updateCategory,
    addSubCategory,
    removeSubCategory,
    listDeletedCategories,
    restoreCategory,
    permanentlyDeleteCategory,
};
