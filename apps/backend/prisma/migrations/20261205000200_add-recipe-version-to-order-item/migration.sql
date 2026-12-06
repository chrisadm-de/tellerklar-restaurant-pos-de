-- Snapshot of the active ProductRecipe version at sale time, so sales-based
-- theoretical consumption can be reconstructed after later recipe edits.
-- Nullable: older orders have no recorded version.
ALTER TABLE "order_items" ADD COLUMN "recipeVersion" INTEGER;
