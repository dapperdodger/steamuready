locals {
  app_name        = "steamuready"
  aws_region      = "us-east-1"
  domain_name     = "steamuready.com"
  secrets_arn     = var.secrets_arn
  ecr_image_uri   = var.ecr_image_uri
  certificate_arn = var.certificate_arn
  zone_id         = var.zone_id
}

# ── Provider ──────────────────────────────────────────────────────────────────
terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.0"
    }
  }
}

provider "aws" {
  region = local.aws_region
}

# ── Networking ────────────────────────────────────────────────────────────────
resource "aws_vpc" "main" {
  cidr_block           = "10.0.0.0/16"
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = { Name = local.app_name }
}

resource "aws_subnet" "public" {
  count                   = 2
  vpc_id                  = aws_vpc.main.id
  cidr_block              = cidrsubnet("10.0.0.0/16", 8, count.index)
  availability_zone       = data.aws_availability_zones.available.names[count.index]
  map_public_ip_on_launch = true
  tags                    = { Name = "${local.app_name}-public-${count.index}" }
}

resource "aws_subnet" "private" {
  count             = 2
  vpc_id            = aws_vpc.main.id
  cidr_block        = cidrsubnet("10.0.0.0/16", 8, count.index + 10)
  availability_zone = data.aws_availability_zones.available.names[count.index]
  tags              = { Name = "${local.app_name}-private-${count.index}" }
}

data "aws_availability_zones" "available" {}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id
  tags   = { Name = local.app_name }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }
}

resource "aws_route_table_association" "public" {
  count          = 2
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

# NAT Gateway so private subnets (ECS tasks) can reach the internet (ITAD API, EmuReady API)
resource "aws_eip" "nat" {
  domain = "vpc"
}

resource "aws_nat_gateway" "main" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public[0].id
  tags          = { Name = local.app_name }
}

resource "aws_route_table" "private" {
  vpc_id = aws_vpc.main.id
  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.main.id
  }
}

resource "aws_route_table_association" "private" {
  count          = 2
  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = aws_route_table.private.id
}

# ── Security groups ───────────────────────────────────────────────────────────
resource "aws_security_group" "alb" {
  name   = "${local.app_name}-alb"
  vpc_id = aws_vpc.main.id

  ingress {
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "app" {
  name   = "${local.app_name}-app"
  vpc_id = aws_vpc.main.id

  ingress {
    from_port       = 3000
    to_port         = 3000
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "redis" {
  name   = "${local.app_name}-redis"
  vpc_id = aws_vpc.main.id

  ingress {
    from_port       = 6379
    to_port         = 6379
    protocol        = "tcp"
    security_groups = [aws_security_group.app.id]
  }
}

# ── ElastiCache Redis ─────────────────────────────────────────────────────────
resource "aws_elasticache_subnet_group" "main" {
  name       = local.app_name
  subnet_ids = aws_subnet.private[*].id
}

# Auth token: alphanumeric only (ElastiCache rejects @, /, space)
resource "random_password" "redis_auth" {
  length  = 32
  special = false
}

resource "aws_secretsmanager_secret" "redis_auth" {
  name = "${local.app_name}/redis-auth-token"
}

resource "aws_secretsmanager_secret_version" "redis_auth" {
  secret_id     = aws_secretsmanager_secret.redis_auth.id
  secret_string = random_password.redis_auth.result
}

resource "aws_elasticache_replication_group" "redis" {
  replication_group_id       = local.app_name
  description                = "${local.app_name} Redis"
  engine                     = "redis"
  engine_version             = "7.0"
  node_type                  = "cache.t4g.micro"
  num_cache_clusters         = 1
  parameter_group_name       = "default.redis7"
  port                       = 6379
  subnet_group_name          = aws_elasticache_subnet_group.main.name
  security_group_ids         = [aws_security_group.redis.id]
  auth_token                 = random_password.redis_auth.result
  transit_encryption_enabled = true
}

# ── IAM — task execution role (ECS agent) and task role (app itself) ──────────
resource "aws_iam_role" "execution" {
  name = "${local.app_name}-execution"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role" "task" {
  name = "${local.app_name}-task"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "task_secrets" {
  name = "read-secrets"
  role = aws_iam_role.task.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["secretsmanager:GetSecretValue"]
      Resource = [local.secrets_arn, aws_secretsmanager_secret.redis_auth.arn]
    }]
  })
}

resource "aws_iam_role_policy" "task_ses" {
  name = "send-email"
  role = aws_iam_role.task.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["ses:SendEmail", "ses:SendRawEmail"]
      Resource = "*"
    }]
  })
}

# Account-level automatic suppression: SES stops sending to any address that
# hard-bounces or complains, with no application code or SNS webhook needed.
# This is the bounce/complaint-handling mechanism described in the AWS SES
# production-access request (see the email-alerts spec's "Deliverability &
# SES-production-access compliance" section).
resource "aws_sesv2_account_suppression_attributes" "this" {
  suppressed_reasons = ["BOUNCE", "COMPLAINT"]
}

# ── CloudWatch log group (so you can see app logs) ────────────────────────────
resource "aws_cloudwatch_log_group" "app" {
  name              = "/ecs/${local.app_name}"
  retention_in_days = 7
}

# ── ECS cluster and task definition ──────────────────────────────────────────
resource "aws_ecs_cluster" "main" {
  name = local.app_name
}

resource "aws_ecs_task_definition" "app" {
  family                   = local.app_name
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  container_definitions = jsonencode([{
    name      = local.app_name
    image     = local.ecr_image_uri
    essential = true

    portMappings = [{
      containerPort = 3000
      protocol      = "tcp"
    }]

    # NOTE: email alerts need SES_FROM_EMAIL, APP_BASE_URL, and UNSUBSCRIBE_SECRET too —
    # add them to the Secrets Manager blob referenced by AWS_SECRETS_ARN (or as plain
    # `environment` entries below, for the non-secret ones) before deploying this feature.
    environment = [
      { name = "NODE_ENV", value = "production" },
      { name = "PORT", value = "3000" },
      { name = "AWS_SECRETS_ARN", value = local.secrets_arn },
    ]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.app.name
        awslogs-region        = local.aws_region
        awslogs-stream-prefix = "ecs"
      }
    }

    healthCheck = {
      command     = ["CMD-SHELL", "wget -qO- http://localhost:3000/api/status || exit 1"]
      interval    = 30
      timeout     = 5
      retries     = 3
      startPeriod = 60
    }
  }])
}

# ── ALB ───────────────────────────────────────────────────────────────────────
resource "aws_lb" "main" {
  name               = local.app_name
  internal           = false
  load_balancer_type = "application"
  security_groups    = [aws_security_group.alb.id]
  subnets            = aws_subnet.public[*].id
}

resource "aws_lb_target_group" "app" {
  name        = local.app_name
  port        = 3000
  protocol    = "HTTP"
  vpc_id      = aws_vpc.main.id
  target_type = "ip"

  health_check {
    path                = "/api/status"
    interval            = 30
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.main.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type = "redirect"
    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.main.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = local.certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.app.arn
  }
}

# ── ECS service ───────────────────────────────────────────────────────────────
resource "aws_ecs_service" "app" {
  name            = local.app_name
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.app.arn
  desired_count   = 2
  launch_type     = "FARGATE"

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.app.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.app.arn
    container_name   = local.app_name
    container_port   = 3000
  }

  depends_on = [aws_lb_listener.https]
}

# ── Route 53 DNS record pointing domain at the ALB ────────────────────────────
resource "aws_route53_record" "app" {
  zone_id = local.zone_id
  name    = local.domain_name
  type    = "A"

  alias {
    name                   = aws_lb.main.dns_name
    zone_id                = aws_lb.main.zone_id
    evaluate_target_health = true
  }
}

# ── RDS PostgreSQL ────────────────────────────────────────────────────────────
resource "aws_security_group" "rds" {
  name   = "${local.app_name}-rds"
  vpc_id = aws_vpc.main.id

  ingress {
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_security_group.app.id]
  }
}

resource "aws_db_subnet_group" "main" {
  name       = local.app_name
  subnet_ids = aws_subnet.private[*].id
}

resource "random_password" "db_password" {
  length  = 32
  special = false
}

resource "aws_db_instance" "main" {
  identifier        = local.app_name
  engine            = "postgres"
  engine_version    = "16"
  instance_class    = "db.t4g.micro"
  allocated_storage = 20
  storage_type      = "gp2"
  storage_encrypted = true

  db_name  = "steamuready"
  username = "steamuready"
  password = random_password.db_password.result

  db_subnet_group_name   = aws_db_subnet_group.main.name
  vpc_security_group_ids = [aws_security_group.rds.id]

  backup_retention_period = 7
  skip_final_snapshot     = true
  deletion_protection     = false

  tags = { Name = local.app_name }
}

# ── Outputs ───────────────────────────────────────────────────────────────────
output "app_url" {
  value = "https://${local.domain_name}"
}

output "alb_dns_name" {
  description = "Open this URL in your browser to reach the app"
  value       = "https://${aws_lb.main.dns_name}"
}

output "redis_url" {
  description = "Paste this into the REDIS_URL secret in Secrets Manager (includes auth token)"
  value       = "rediss://:${random_password.redis_auth.result}@${aws_elasticache_replication_group.redis.primary_endpoint_address}:6379"
  sensitive   = true
}

output "database_url" {
  description = "Paste this into the DATABASE_URL secret in Secrets Manager"
  value       = "postgresql://steamuready:${random_password.db_password.result}@${aws_db_instance.main.address}:5432/steamuready"
  sensitive   = true
}

# ── Live Steam price job: metrics, alarms, email ─────────────────────────────
# The job logs one JSON line per pass:
#   {"event":"steam_price_pass","status":"ok|aborted","batches":B,"failedBatches":F,...}
# See docs/superpowers/specs/2026-12-17-steam-live-prices-design.md.
locals {
  metrics_namespace = "SteamUReady"
}

resource "aws_cloudwatch_log_metric_filter" "steam_price_pass_ok" {
  name           = "SteamPricePassOk"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.event = \"steam_price_pass\" && $.status = \"ok\" }"

  metric_transformation {
    name      = "SteamPricePassOk"
    namespace = local.metrics_namespace
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "steam_price_batches" {
  name           = "SteamPriceBatches"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.event = \"steam_price_pass\" }"

  metric_transformation {
    name      = "SteamPriceBatches"
    namespace = local.metrics_namespace
    value     = "$.batches"
  }
}

resource "aws_cloudwatch_log_metric_filter" "steam_price_failed_batches" {
  name           = "SteamPriceFailedBatches"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.event = \"steam_price_pass\" }"

  metric_transformation {
    name      = "SteamPriceFailedBatches"
    namespace = local.metrics_namespace
    value     = "$.failedBatches"
  }
}

resource "aws_sns_topic" "alerts" {
  name = "${local.app_name}-alerts"
}

resource "aws_sns_topic_subscription" "alerts_email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

# Fires if no successful pass is logged for 90 min — also covers the job or
# the whole app being down, since missing data counts as breaching.
resource "aws_cloudwatch_metric_alarm" "steam_prices_no_successful_pass" {
  alarm_name          = "steam-prices-no-successful-pass"
  alarm_description   = "No successful live Steam price pass in 90 minutes. Site has fallen back to ITAD prices."
  namespace           = local.metrics_namespace
  metric_name         = "SteamPricePassOk"
  statistic           = "Sum"
  period              = 1800
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  treat_missing_data  = "breaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "steam_prices_failure_ratio" {
  alarm_name          = "steam-prices-failure-ratio"
  alarm_description   = "More than 20% of live Steam price requests failed in a pass (rate limiting or Steam errors)."
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0.2
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]

  metric_query {
    id          = "ratio"
    expression  = "IF(batches > 0, failed / batches, 0)"
    label       = "Failed batch ratio"
    return_data = true
  }

  metric_query {
    id = "failed"
    metric {
      namespace   = local.metrics_namespace
      metric_name = "SteamPriceFailedBatches"
      stat        = "Sum"
      period      = 1800
    }
  }

  metric_query {
    id = "batches"
    metric {
      namespace   = local.metrics_namespace
      metric_name = "SteamPriceBatches"
      stat        = "Sum"
      period      = 1800
    }
  }
}
