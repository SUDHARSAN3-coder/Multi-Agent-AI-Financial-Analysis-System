from typing import Literal

from pydantic import BaseModel, Field, model_validator


class ComparisonRequest(BaseModel):
    mode: Literal["companies", "periods"] = "companies"
    left_document_id: str = Field(min_length=1, max_length=200)
    right_document_id: str | None = Field(default=None, max_length=200)
    left_company_name: str | None = Field(default=None, max_length=160)
    right_company_name: str | None = Field(default=None, max_length=160)
    confirm_company_identity: bool = False
    period: str | None = Field(default=None, max_length=80)
    previous_period: str | None = Field(default=None, max_length=80)
    current_period: str | None = Field(default=None, max_length=80)
    scope: Literal["standalone", "consolidated"] | None = None

    @model_validator(mode="after")
    def validate_mode_inputs(self):
        if self.mode == "companies":
            if not self.right_document_id:
                raise ValueError("Company comparison requires two documents.")
            if self.left_document_id == self.right_document_id:
                raise ValueError("Choose two different documents.")
            if not self.period:
                raise ValueError("Company comparison requires a shared reporting period.")
        elif not self.previous_period or not self.current_period or self.previous_period == self.current_period:
            raise ValueError("Period comparison requires two different reporting periods.")
        return self
