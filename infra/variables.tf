variable "project_id" {
  type        = string
  description = "A project made for this demo only."
}

variable "billing_account" {
  type        = string
  description = "Billing account id for the budget, in the form XXXXXX-XXXXXX-XXXXXX."
}

variable "image" {
  type        = string
  description = "The pushed image, for example <image_repository>/app:v1."
}

variable "region" {
  type    = string
  default = "europe-west2" # London
}

variable "budget_amount" {
  type    = number
  default = 15
}

variable "budget_currency" {
  type        = string
  default     = "GBP"
  description = "Must be the currency of the billing account."
}

variable "viewers" {
  type        = list(string)
  default     = []
  description = "Who may open the service, for example [\"user:you@example.com\"]."
}
