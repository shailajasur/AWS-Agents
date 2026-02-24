#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { AgentCoreEvalsStack } from '../lib/agentcore-evals-stack';

const app = new cdk.App();
new AgentCoreEvalsStack(app, 'AgentCoreEvalsStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region:  process.env.CDK_DEFAULT_REGION ?? 'us-east-1',
  },
});
