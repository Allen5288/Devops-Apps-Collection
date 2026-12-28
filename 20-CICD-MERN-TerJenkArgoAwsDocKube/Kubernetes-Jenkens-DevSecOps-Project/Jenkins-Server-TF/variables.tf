variable "vpc-name" {}
variable "igw-name" {}
variable "rt-name" {}
variable "subnet-name" {}
variable "sg-name" {}
variable "instance-name" {}
variable "key-name" {}
variable "iam-role" {}
variable "allowed-cidrs" {
  description = "CIDR blocks allowed to reach SSH/Jenkins/Sonar; must not be 0.0.0.0/0"
  type        = list(string)

  validation {
    condition     = !contains(var.allowed-cidrs, "0.0.0.0/0")
    error_message = "allowed-cidrs must not contain 0.0.0.0/0."
  }
}
