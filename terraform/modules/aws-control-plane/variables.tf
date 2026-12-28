# =============================================================================
# Open-Inspect - AWS control plane
# =============================================================================
# One EC2 instance running the compose stack from docker-compose.yml plus the
# docker-compose.aws.yml overlay, with a persistent EBS volume for its data,
# S3 for media and backups, and Caddy terminating TLS on the instance itself.
#
# Nothing here depends on Cloudflare. DNS is the operator's: the module
# publishes an Elastic IP and a hostname and, unless given a Route 53 zone,
# creates no records at all.

variable "name" {
  description = "Prefix for every resource this module creates, e.g. \"open-inspect-staging\". Also the SSM parameter path segment."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$", var.name))
    error_message = "name must be 3-40 lowercase alphanumeric or hyphen characters and may not start or end with a hyphen."
  }
}

variable "hostname" {
  description = "Public FQDN this control plane answers on. Caddy obtains a Let's Encrypt certificate for it over ACME HTTP-01, so it must resolve to the module's Elastic IP before the stack is expected to serve HTTPS."
  type        = string
}

# ---------------------------------------------------------------------------
# Instance
# ---------------------------------------------------------------------------

variable "instance_type" {
  description = "EC2 instance type. Must be arm64 (Graviton): the control-plane image has no amd64 build. Checked against the instance type's advertised architectures rather than its family name, so newer Graviton generations need no change here."
  type        = string
  default     = "t4g.small"

}

variable "control_plane_image" {
  description = "Image the instance runs, including its tag. Defaults to the module's own ECR repository at the tag in control_plane_image_tag."
  type        = string
  default     = null
}

variable "control_plane_image_tag" {
  description = "Tag in the module's ECR repository to run, when control_plane_image is not set."
  type        = string
  default     = "latest"
}

variable "ssh_key_name" {
  description = "EC2 key pair to attach, for the rare case a console session is needed. Shell access is over SSM Session Manager, and the security group admits no inbound SSH either way."
  type        = string
  default     = null
}

# ---------------------------------------------------------------------------
# Network
# ---------------------------------------------------------------------------

variable "vpc_cidr" {
  description = "CIDR for the VPC this module creates."
  type        = string
  default     = "10.20.0.0/16"
}

variable "subnet_cidr" {
  description = "CIDR for the single public subnet the instance sits in. There is no private subnet and no NAT gateway: a NAT gateway costs more per month than everything else here together, and the instance reaches AWS over its public address."
  type        = string
  default     = "10.20.1.0/24"
}

variable "availability_zone" {
  description = "AZ for the subnet and the data volume. Null picks the region's first. The volume and the instance must share it, so changing this after the volume holds data means a snapshot restore."
  type        = string
  default     = null
}

variable "ingress_cidrs" {
  description = "Who may reach ports 80 and 443. Port 80 must stay open to the internet for the ACME HTTP-01 challenge; narrowing this list will stop certificate issuance and renewal."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

# ---------------------------------------------------------------------------
# Data volume
# ---------------------------------------------------------------------------

variable "data_volume_size_gb" {
  description = "Size of the EBS data volume. It holds Docker's data root, so it carries the images and every named volume as well as the databases."
  type        = number
  default     = 50
}

variable "data_volume_snapshot_id" {
  description = "Snapshot to create the data volume from, for a restore. Null creates an empty volume."
  type        = string
  default     = null
}

variable "snapshot_retention_count" {
  description = "Daily data-volume snapshots kept by Data Lifecycle Manager."
  type        = number
  default     = 14
}

variable "snapshot_schedule_utc" {
  description = "Time of day the daily snapshot runs, HH:MM in UTC."
  type        = string
  default     = "07:00"
}

# ---------------------------------------------------------------------------
# Storage and configuration
# ---------------------------------------------------------------------------

variable "config" {
  description = "Non-secret `.env` entries Terraform owns, written to SSM as String parameters. Merged over the values the module derives from its own resources, so an entry here wins. Empty values are dropped: the host reads a missing variable and an empty one the same way. CONTROL_PLANE_IMAGE is not settable here; see `control_plane_image_tag`."
  type        = map(string)
  default     = {}

  validation {
    # It has its own resource, at the same SSM name, because CI owns its value
    # after the first deploy. An entry here would be a second resource writing
    # the same parameter -- an apply that fails, or one that quietly puts the
    # deployed version back. `control_plane_image_tag` sets the first boot's.
    condition     = !contains(keys(var.config), "CONTROL_PLANE_IMAGE")
    error_message = "config must not set CONTROL_PLANE_IMAGE; use control_plane_image_tag for the first boot, and a deploy for every value after it."
  }

  validation {
    condition     = !contains(keys(var.config), "WEB_IMAGE")
    error_message = "config must not set WEB_IMAGE; the module creates it when `web` is set, and a deploy moves it after that."
  }
}

variable "secret_names" {
  description = "`.env` keys held as SecureString parameters, replacing the module's default inventory rather than adding to it. Null uses the default. The module creates each name with a placeholder and never reads the value back, so the inventory is Terraform's and the values are the operator's -- which also means removing a name here deletes that parameter and the operator's secret with it."
  type        = set(string)
  default     = null
}

variable "force_destroy_storage" {
  description = "Allow `terraform destroy` to empty the media and backup buckets and the image registry. False keeps a destroy from taking the backups with it -- and also makes a destroy fail outright once CI has pushed an image, which is the right answer for production and the wrong one for an environment meant to be torn down and stood back up."
  type        = bool
  default     = false
}

# ---------------------------------------------------------------------------
# Observability and schedules
# ---------------------------------------------------------------------------

variable "log_retention_days" {
  description = "Days the deployment keeps its logs: the CloudWatch log group the containers write to, and the S3 access logs of the media and backups buckets."
  type        = number
  default     = 30
}

variable "alarm_topic_arn" {
  description = "SNS topic the instance status-check alarms notify. Null creates the alarms with no action, so they are visible in the console but page no one."
  type        = string
  default     = null
}

variable "out_of_hours_stop" {
  description = "Cron expressions stopping and starting the instance on a schedule, in the timezone below. Null leaves it running. Staging is the case for this; the stop is a clean ACPI shutdown, so the stack drains the way it does on a deploy."
  type = object({
    stop_cron  = string
    start_cron = string
    timezone   = optional(string, "UTC")
  })
  default = null
}

# ---------------------------------------------------------------------------
# Deploys from GitHub Actions (optional)
# ---------------------------------------------------------------------------

variable "github_deploy" {
  description = <<-EOT
    Lets one GitHub Actions environment deploy this stack over OIDC, with no AWS access key anywhere. Null creates no role and no provider, and the environment is deployed by hand.

    `repository` is "owner/name" -- or "owner@owner-id/name@repo-id" for a repository on GitHub's immutable subject claims, which is every repository created after 2026-07-15 and any that has opted in. `environment` is the GitHub environment the deploy job requests -- the trust policy pins both, so an environment's approval gate is also the AWS access gate. `oidc_provider_arn` reuses an existing account-wide provider; leave it null in the first environment and pass that one's `github_oidc_provider_arn` output to the second, because the provider is a singleton per account.
  EOT
  type = object({
    repository        = string
    environment       = string
    oidc_provider_arn = optional(string)
  })
  default = null

  validation {
    condition     = var.github_deploy == null || can(regex("^[^/]+/[^/]+$", var.github_deploy.repository))
    error_message = "github_deploy.repository must be \"owner/name\"."
  }
}

# ---------------------------------------------------------------------------
# Web app (optional)
# ---------------------------------------------------------------------------

variable "web" {
  description = "Runs the web app on this instance, behind the same Caddy, instead of on Vercel or Cloudflare. Null leaves the web app where it is. `hostname` is the FQDN it answers on; it must differ from `hostname` and, like it, resolve to the Elastic IP before Caddy can obtain its certificate. Setting it also derives the control plane's WEB_APP_URL."
  type = object({
    hostname = string
  })
  default = null

  validation {
    condition     = var.web == null || try(lower(var.web.hostname) != lower(var.hostname), false)
    error_message = "web.hostname must differ from hostname: the control plane and the web app both serve /api and cannot share a host."
  }
}

# ---------------------------------------------------------------------------
# DNS (optional; the module creates no records without a zone)
# ---------------------------------------------------------------------------

variable "route53_zone_id" {
  description = "Route 53 hosted zone to create an A record for `hostname` in. Null means the operator points their own DNS at the Elastic IP; the module needs no DNS provider and no credential for one."
  type        = string
  default     = null
}

variable "tags" {
  description = "Tags applied to every resource."
  type        = map(string)
  default     = {}
}

variable "repository_root" {
  description = "Checkout the stack files are uploaded from. The default reaches the repository root from the module's own directory; moving this module means changing it."
  type        = string
  default     = null
}

variable "compose_plugin_version" {
  description = "Docker Compose plugin release the instance installs. Amazon Linux 2023 packages no Compose v2 plugin, so this is the only source. Needs to be at least 2.24, where the `!reset` and `!override` tags docker-compose.aws.yml uses were introduced."
  type        = string
  default     = "2.31.0"
}

variable "compose_plugin_sha256" {
  description = "Expected sha256 of the linux/aarch64 Compose plugin for compose_plugin_version. Checked on the instance before the binary is made executable; change both together."
  type        = string
  default     = "a1f85584584d0c3c489f31f015c97eb543f1f0949fdc5ce3ded88c05a5188729"
}

variable "ec2_sandboxes" {
  description = "EC2 sandboxes in this account (SANDBOX_PROVIDER=ec2; docs/EC2_SANDBOX_PROVIDER.md). Null creates nothing. `{}` creates the sandbox subnet, security group and instance profile, which the AMI build needs. Setting `ami_id` (built by `npm run sandbox:images -- build --provider ec2`) also grants the control plane its EC2 permissions and switches the deployment to the ec2 provider. `instance_type` overrides the provider's default for every sandbox. `subnet_cidr` overrides the sandbox subnet, which otherwise is `cidrsubnet(vpc_cidr, 8, 2)`; set it when `vpc_cidr` or `subnet_cidr` is customised. `retention_ms` and `unattended_retention_ms` override how long a stopped sandbox is kept before it is deleted; the second covers automation, GitHub bot, archived and cancelled sessions."
  type = object({
    ami_id                  = optional(string)
    instance_type           = optional(string)
    subnet_cidr             = optional(string)
    retention_ms            = optional(number)
    unattended_retention_ms = optional(number)
  })
  default = null

  validation {
    condition     = var.ec2_sandboxes == null || try(var.ec2_sandboxes.ami_id == null || can(regex("^ami-[0-9a-f]+$", var.ec2_sandboxes.ami_id)), false)
    error_message = "ec2_sandboxes.ami_id must be an AMI id (ami-...)."
  }

  # The control plane replaces a value below MIN_SANDBOX_RETENTION_MS or above Number.MAX_SAFE_INTEGER with its default.
  validation {
    condition = alltrue([
      for ms in [try(var.ec2_sandboxes.retention_ms, null), try(var.ec2_sandboxes.unattended_retention_ms, null)] :
      ms == null || try(ms >= 60000 && ms <= 9007199254740991 && floor(ms) == ms, false)
    ])
    error_message = "ec2_sandboxes.retention_ms and unattended_retention_ms must be whole numbers from 60000 to 9007199254740991."
  }
}
