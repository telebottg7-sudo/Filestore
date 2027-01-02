-- NULL inherits the existing platform timer; zero explicitly disables it.
ALTER TABLE delivery_bots ADD COLUMN IF NOT EXISTS auto_delete_minutes INTEGER
  CHECK (auto_delete_minutes BETWEEN 0 AND 2820);
