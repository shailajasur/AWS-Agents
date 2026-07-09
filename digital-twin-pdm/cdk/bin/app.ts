#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { DigitalTwinStack } from '../lib/digital-twin-stack';

const app = new cdk.App();

new DigitalTwinStack(app, 'DigitalTwinPdmStack', {
  // This account uses a restricted CDK bootstrap where deployments run with the
  // caller's own credentials rather than the default CDK pipeline roles.
  // CliCredentialsStackSynthesizer skips assuming the deploy/exec roles and
  // uses the current CLI credentials for asset publishing and deployment.
  synthesizer: new cdk.CliCredentialsStackSynthesizer(),
  // Uses the account/region from your current AWS CLI credentials/profile.
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
  description: 'Digital Twin predictive-maintenance demo (Lambda + HTTP API + TwinMaker + CloudFront)',
  tags: {
    project: 'digital-twin-pdm-demo',
    owner: 'presidio',
  },
});
