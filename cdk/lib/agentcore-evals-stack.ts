import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cr from 'aws-cdk-lib/custom-resources';

// ── Constants ──────────────────────────────────────────────────────────────
const REGION     = 'us-east-1';
const MODEL_ID   = 'us.anthropic.claude-3-haiku-20240307-v1:0';

// OTEL service name — must match dataSourceConfig.cloudWatchLogs.serviceNames in eval config
const OTEL_SERVICE_NAME = 'travel-agent';

// CloudWatch log groups for OTEL data
const AGENT_EVENTS_LOG_GROUP = '/agentcore/travel-agent/events';
const SPANS_LOG_GROUP        = 'aws/spans'; // global AWS spans group (no leading slash)
const EVAL_OUTPUT_LOG_GROUP  = '/aws/bedrock-agentcore/evaluations/travel-agent';

// Online eval config — underscores required, no hyphens
const ONLINE_EVAL_CONFIG_NAME = 'travel_agent_online_eval';

function lg(scope: Construct, id: string, name: string, retain = false): logs.LogGroup {
  return new logs.LogGroup(scope, id, {
    logGroupName:    name,
    retention:       logs.RetentionDays.ONE_WEEK,
    removalPolicy:   retain ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
  });
}

export class AgentCoreEvalsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const ACCOUNT_ID = this.account;

    // ── 1. CloudWatch Log Groups ───────────────────────────────────────────
    const agentEventsLG = lg(this, 'AgentEventsLG', AGENT_EVENTS_LOG_GROUP);
    // aws/spans is a global AWS-managed group — NOT created by CDK (reserved namespace)
    // Reference it by ARN directly in IAM policies.
    const evalOutputLG = lg(this, 'EvalOutputLG', EVAL_OUTPUT_LOG_GROUP);

    // ── 2. Travel Agent IAM Role ───────────────────────────────────────────
    const travelAgentRole = new iam.Role(this, 'TravelAgentRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    travelAgentRole.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
    );
    // Bedrock model invocation for Strands agent
    travelAgentRole.addToPolicy(new iam.PolicyStatement({
      actions: ['bedrock:InvokeModel', 'bedrock:Converse', 'bedrock:InvokeModelWithResponseStream'],
      resources: ['*'],
    }));
    // OTEL spans → X-Ray OTLP endpoint → /aws/spans
    travelAgentRole.addToPolicy(new iam.PolicyStatement({
      actions: [
        'xray:PutTraceSegments',
        'xray:PutTelemetryRecords',
        'xray:GetSamplingRules',
        'xray:GetSamplingTargets',
      ],
      resources: ['*'],
    }));
    // OTEL logs → CloudWatch OTLP endpoint → agent events log group
    travelAgentRole.addToPolicy(new iam.PolicyStatement({
      actions: [
        'logs:CreateLogGroup',
        'logs:CreateLogStream',
        'logs:PutLogEvents',
        'logs:DescribeLogGroups',
        'logs:DescribeLogStreams',
      ],
      resources: [
        agentEventsLG.logGroupArn,
        `${agentEventsLG.logGroupArn}:*`,
        `arn:aws:logs:${REGION}:${ACCOUNT_ID}:log-group:${SPANS_LOG_GROUP}`,
        `arn:aws:logs:${REGION}:${ACCOUNT_ID}:log-group:${SPANS_LOG_GROUP}:*`,
      ],
    }));

    // ── 3. Shared OTEL environment variables for agent Lambdas ────────────
    const otelEnv = {
      OTEL_PYTHON_DISTRO:                  'aws_distro',
      OTEL_PYTHON_CONFIGURATOR:            'aws_configurator',
      OTEL_EXPORTER_OTLP_PROTOCOL:         'http/protobuf',
      // Traces → X-Ray OTLP → /aws/spans
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT:  `https://xray.${REGION}.amazonaws.com/v1/traces`,
      OTEL_TRACES_EXPORTER:                'otlp',
      OTEL_EXPORTER_OTLP_TRACES_PROTOCOL:  'http/protobuf',
      // Events/logs → CloudWatch OTLP → /agentcore/travel-agent/events
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT:    `https://logs.${REGION}.amazonaws.com/v1/logs`,
      OTEL_LOGS_EXPORTER:                  'otlp',
      OTEL_EXPORTER_OTLP_LOGS_PROTOCOL:    'http/protobuf',
      OTEL_RESOURCE_ATTRIBUTES:            `service.name=${OTEL_SERVICE_NAME}`,
      OTEL_AWS_APPLICATION_SIGNALS_ENABLED:'false',
    };

    // ── 4. Travel Agent v1 (basic prompt) ─────────────────────────────────
    const travelAgentV1 = new lambda.Function(this, 'TravelAgentV1', {
      functionName: 'AgentCoreEvals-TravelAgent-v1',
      runtime:      lambda.Runtime.PYTHON_3_12,
      handler:      'handler.handler',
      code:         lambda.Code.fromAsset('../lambdas/travel_agent'),
      role:         travelAgentRole,
      timeout:      cdk.Duration.minutes(3),
      memorySize:   1024,
      logGroup:     lg(this, 'TravelAgentV1LG', '/aws/lambda/AgentCoreEvals-TravelAgent-v1'),
      environment: {
        MODEL_ID,
        AGENT_VERSION: 'v1',
        OTEL_EXPORTER_OTLP_LOGS_HEADERS:
          `x-aws-log-group=${AGENT_EVENTS_LOG_GROUP},x-aws-log-stream=travel-agent-v1`,
        ...otelEnv,
      },
    });

    // ── 5. Travel Agent v2 (optimized prompt) ─────────────────────────────
    const travelAgentV2 = new lambda.Function(this, 'TravelAgentV2', {
      functionName: 'AgentCoreEvals-TravelAgent-v2',
      runtime:      lambda.Runtime.PYTHON_3_12,
      handler:      'handler.handler',
      code:         lambda.Code.fromAsset('../lambdas/travel_agent'),
      role:         travelAgentRole,
      timeout:      cdk.Duration.minutes(3),
      memorySize:   1024,
      logGroup:     lg(this, 'TravelAgentV2LG', '/aws/lambda/AgentCoreEvals-TravelAgent-v2'),
      environment: {
        MODEL_ID,
        AGENT_VERSION: 'v2',
        OTEL_EXPORTER_OTLP_LOGS_HEADERS:
          `x-aws-log-group=${AGENT_EVENTS_LOG_GROUP},x-aws-log-stream=travel-agent-v2`,
        ...otelEnv,
      },
    });

    // ── 6. AgentCore Evaluation Execution Role ────────────────────────────
    // Trusted by bedrock-agentcore.amazonaws.com with source conditions
    const agentCoreEvalRole = new iam.Role(this, 'AgentCoreEvalRole', {
      roleName:    'AgentCoreEvalRole-TravelAgent',
      assumedBy:  new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com'),
      description: 'Role assumed by AgentCore to read traces and run LLM-as-judge evaluators',
    });

    // Override trust policy with required conditions (L1 escape hatch)
    const cfnEvalRole = agentCoreEvalRole.node.defaultChild as iam.CfnRole;
    cfnEvalRole.assumeRolePolicyDocument = {
      Version: '2012-10-17',
      Statement: [{
        Effect:    'Allow',
        Principal: { Service: 'bedrock-agentcore.amazonaws.com' },
        Action:    'sts:AssumeRole',
        Condition: {
          StringEquals: {
            'aws:SourceAccount': ACCOUNT_ID,
            'aws:ResourceAccount': ACCOUNT_ID,
          },
          ArnLike: {
            'aws:SourceArn': [
              `arn:aws:bedrock-agentcore:${REGION}:${ACCOUNT_ID}:evaluator/*`,
              `arn:aws:bedrock-agentcore:${REGION}:${ACCOUNT_ID}:online-evaluation-config/*`,
            ],
          },
        },
      }],
    };

    // Read agent traces from CloudWatch
    agentCoreEvalRole.addToPolicy(new iam.PolicyStatement({
      sid: 'CWLogRead',
      actions: [
        'logs:DescribeLogGroups',
        'logs:StartQuery',
        'logs:GetQueryResults',
        'logs:FilterLogEvents',
        'logs:GetLogEvents',
      ],
      resources: ['*'],
    }));
    // Write evaluation output
    agentCoreEvalRole.addToPolicy(new iam.PolicyStatement({
      sid: 'CWLogWrite',
      actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
      resources: [evalOutputLG.logGroupArn, `${evalOutputLG.logGroupArn}:*`],
    }));
    // Required: index policy on /aws/spans
    agentCoreEvalRole.addToPolicy(new iam.PolicyStatement({
      sid: 'CWIndexPolicy',
      actions: ['logs:DescribeIndexPolicies', 'logs:PutIndexPolicy'],
      resources: [
        `arn:aws:logs:${REGION}:${ACCOUNT_ID}:log-group:${SPANS_LOG_GROUP}`,
        `arn:aws:logs:${REGION}:${ACCOUNT_ID}:log-group:${SPANS_LOG_GROUP}:*`,
      ],
    }));
    // LLM-as-judge model invocation
    agentCoreEvalRole.addToPolicy(new iam.PolicyStatement({
      sid: 'BedrockInvoke',
      actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
      resources: [
        `arn:aws:bedrock:${REGION}::foundation-model/*`,
        `arn:aws:bedrock:${REGION}:${ACCOUNT_ID}:inference-profile/*`,
      ],
    }));

    // ── 7. Eval Trigger Lambda Role ────────────────────────────────────────
    const evalTriggerRole = new iam.Role(this, 'EvalTriggerRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    evalTriggerRole.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
    );
    evalTriggerRole.addToPolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:Evaluate'],
      resources: ['*'],
    }));
    evalTriggerRole.addToPolicy(new iam.PolicyStatement({
      actions: [
        'logs:StartQuery',
        'logs:GetQueryResults',
        'logs:DescribeLogGroups',
        'logs:FilterLogEvents',
        'logs:GetLogEvents',
      ],
      resources: ['*'],
    }));
    evalTriggerRole.addToPolicy(new iam.PolicyStatement({
      actions: [
        'bedrock-agentcore:CreateOnlineEvaluationConfig',
        'bedrock-agentcore:GetOnlineEvaluationConfig',
        'bedrock-agentcore:DeleteOnlineEvaluationConfig',
        'bedrock-agentcore:ListOnlineEvaluationConfigs',
      ],
      resources: ['*'],
    }));
    evalTriggerRole.addToPolicy(new iam.PolicyStatement({
      actions: ['iam:PassRole'],
      resources: [agentCoreEvalRole.roleArn],
    }));

    // ── 8. Eval Trigger Lambda ─────────────────────────────────────────────
    const evalTriggerLambda = new lambda.Function(this, 'EvalTriggerLambda', {
      functionName: 'AgentCoreEvals-EvalTrigger',
      runtime:      lambda.Runtime.PYTHON_3_12,
      handler:      'handler.handler',
      code:         lambda.Code.fromAsset('../lambdas/eval_trigger'),
      role:         evalTriggerRole,
      timeout:      cdk.Duration.minutes(5),
      logGroup:     lg(this, 'EvalTriggerLG', '/aws/lambda/AgentCoreEvals-EvalTrigger'),
      environment: {
        REGION,
        SPANS_LOG_GROUP,
        AGENT_EVENTS_LOG_GROUP,
        EVAL_ROLE_ARN:            agentCoreEvalRole.roleArn,
        ONLINE_EVAL_CONFIG_NAME,
      },
    });

    // ── 9. Demo Lambda Role ────────────────────────────────────────────────
    const demoRole = new iam.Role(this, 'DemoLambdaRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    demoRole.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
    );
    demoRole.addToPolicy(new iam.PolicyStatement({
      actions: ['lambda:InvokeFunction'],
      resources: [
        travelAgentV1.functionArn,
        travelAgentV2.functionArn,
        evalTriggerLambda.functionArn,
      ],
    }));

    // ── 10. Demo Lambda + Function URL ─────────────────────────────────────
    const demoLambda = new lambda.Function(this, 'DemoLambda', {
      functionName: 'AgentCoreEvals-Demo',
      runtime:      lambda.Runtime.PYTHON_3_12,
      handler:      'handler.handler',
      code:         lambda.Code.fromAsset('../lambdas/demo'),
      role:         demoRole,
      timeout:      cdk.Duration.minutes(10),
      logGroup:     lg(this, 'DemoLambdaLG', '/aws/lambda/AgentCoreEvals-Demo'),
      environment: {
        V1_FN_NAME:           travelAgentV1.functionName,
        V2_FN_NAME:           travelAgentV2.functionName,
        EVAL_TRIGGER_FN_NAME: evalTriggerLambda.functionName,
      },
    });

    const demoUrl = demoLambda.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
      cors: {
        allowedOrigins: ['*'],
        allowedMethods: [lambda.HttpMethod.GET, lambda.HttpMethod.POST],
        allowedHeaders: ['content-type'],
      },
    });

    // ── 11. Custom Resource: create AgentCore online eval config ───────────
    // Uses cr.Provider backed by evalTriggerLambda (Python boto3 with pinned
    // boto3>=1.37 that includes bedrock-agentcore-control client).
    const evalConfigProvider = new cr.Provider(this, 'EvalConfigProvider', {
      onEventHandler: evalTriggerLambda,
    });

    new cdk.CustomResource(this, 'OnlineEvalConfig', {
      serviceToken: evalConfigProvider.serviceToken,
      properties: {
        Action:              'cfn_online_config',
        ConfigName:          ONLINE_EVAL_CONFIG_NAME,
        LogGroupNames:       JSON.stringify([AGENT_EVENTS_LOG_GROUP, SPANS_LOG_GROUP]),
        ServiceNames:        JSON.stringify([OTEL_SERVICE_NAME]),
        EvalRoleArn:         agentCoreEvalRole.roleArn,
        SamplingPercentage:  '100',
        Evaluators:          JSON.stringify(['Builtin.Helpfulness', 'Builtin.GoalSuccessRate']),
      },
    });

    // ── 12. Outputs ────────────────────────────────────────────────────────
    new cdk.CfnOutput(this, 'DemoUrl', {
      value:       demoUrl.url,
      description: 'Open in a browser to run the AgentCore Evaluations demo',
    });
    new cdk.CfnOutput(this, 'TravelAgentV1Name',    { value: travelAgentV1.functionName });
    new cdk.CfnOutput(this, 'TravelAgentV2Name',    { value: travelAgentV2.functionName });
    new cdk.CfnOutput(this, 'EvalTriggerName',      { value: evalTriggerLambda.functionName });
    new cdk.CfnOutput(this, 'AgentCoreEvalRoleArn', { value: agentCoreEvalRole.roleArn });
    new cdk.CfnOutput(this, 'AgentEventsLogGroup',  { value: AGENT_EVENTS_LOG_GROUP });
  }
}
