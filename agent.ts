import { Agent, AgentSession, JobContext, WorkerOptions, cli, function_tool } from '@livekit/agents';
import { AutoSubscribe, Room, Participant } from '@livekit/agents';
import { OpenAI } from 'openai';
import { Deepgram } from '@deepgram/sdk';
import { google } from 'googleapis';
import { ServiceAccountCredentials } from 'google-auth-library';
import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';
import { logger } from './services/logger';
import { get_available_equipment, update_equipment_status } from './services/sheetsService';
import { verify_business_license, verify_operator_certification, verify_insurance_coverage } from './services/verificationService';

class ConversationState {
    stage: number;
    customer_license: string | null;
    selected_equipment_id: string | null;
    selected_equipment: string | null;
    agreed_price: number | null;
    operator_license: string | null;
    operator_name: string | null;
    job_address: string | null;
    insurance_policy: string | null;
    verification_passed: boolean;
    booking_completed: boolean;
    current_price_offer: number | null;
    negotiation_count: number;

    constructor() {
        this.stage = 1;
        this.customer_license = null;
        this.selected_equipment_id = null;
        this.selected_equipment = null;
        this.agreed_price = null;
        this.operator_license = null;
        this.operator_name = null;
        this.job_address = null;
        this.insurance_policy = null;
        this.verification_passed = false;
        this.booking_completed = false;
        this.current_price_offer = null;
        this.negotiation_count = 0;
    }
}

// Global state
let state: ConversationState;

async function verify_business_license_tool(license_number: string): Promise<string> {
    logger.info(`Verifying business license: ${license_number}`);
    
    const is_valid = verify_business_license(license_number);
    
    if (is_valid) {
        return `Business license ${license_number} verified successfully. You can proceed to equipment selection.`;
    } else {
        return `Business license ${license_number} could not be verified. Please check the number or contact support.`;
    }
}

async function get_equipment_details_tool(equipment_id: string): Promise<string> {
    logger.info(`Getting equipment details for: ${equipment_id}`);
    
    const equipment = get_equipment_by_id(equipment_id);
    
    if (!equipment) {
        return `Equipment ${equipment_id} not found.`;
    }
    
    // Return details WITHOUT revealing max rate or minimum rate (those are for internal use only)
    return `Equipment Details:
- Name: ${equipment['Equipment Name']}
- Category: ${equipment['Category']}
- Daily Rate: $${equipment['Daily Rate']}
- Operator Cert Required: ${equipment['Operator Cert Required']}
- Min Insurance: $${equipment['Min Insurance'].toLocaleString()}
- Storage Location: ${equipment['Storage Location']}
- Weight Class: ${equipment['Weight Class']}`;
}

async function negotiate_price_tool(equipment_id: string, action: string): Promise<string> {
    logger.info(`negotiate_price_tool called: equipment=${equipment_id}, action=${action}, negotiation_count=${state.negotiation_count}`);
    
    const equipment = get_equipment_by_id(equipment_id);
    if (!equipment) {
        return "Equipment not found.";
    }
    
    const daily_rate = parseInt(equipment['Daily Rate']);
    const min_rate = parseInt(equipment.get('Minimum Rate', daily_rate * 0.8));
    
    // Initialize price offer if first time
    if (state.current_price_offer === null) {
        state.current_price_offer = daily_rate;
    }
    
    if (action === "accept_price") {
        // Customer accepted the current price
        state.agreed_price = state.current_price_offer;
        logger.info(`Customer accepted price: $${state.current_price_offer}`);
        return `Price agreed: $${state.current_price_offer} per day. Pricing is complete. Now call move_to_next_stage_tool() to proceed to operator certification.`;
    }
    
    else if (action === "offer_discount") {
        // Offer a discounted price
        state.negotiation_count += 1;
        const current_offer = state.current_price_offer!;
        
        // If already at minimum, hold firm
        if (current_offer <= min_rate) {
            logger.info(`Already at minimum price: $${min_rate}`);
            return `Current offer: $${current_offer} per day. This is already our absolute lowest rate. We cannot go lower. If customer accepts, call negotiate_price_tool(equipment_id, 'accept_price').`;
        }
        
        // Calculate discount (decreases with each negotiation)
        const negotiation_range = current_offer - min_rate;
        const discount_percent = Math.max(0.10, 0.25 - (state.negotiation_count * 0.05)); // 25%, 20%, 15%, 10%...
        const discount_amount = Math.floor(negotiation_range * discount_percent);
        const new_offer = Math.max(min_rate, current_offer - discount_amount);
        
        // Update state
        state.current_price_offer = new_offer;
        logger.info(`Lowered price from $${current_offer} to $${new_offer}`);
        
        // Return the new offer with guidance
        const remaining_room = new_offer - min_rate;
        if (remaining_room < 50) {
            return `New offer: $${new_offer} per day. This is as low as we can go (at minimum rate). Tell customer this is the best rate possible. If they accept, call negotiate_price_tool(equipment_id, 'accept_price').`;
        } else {
            return `New offer: $${new_offer} per day. You can still negotiate lower if needed. Current offer is $${new_offer - min_rate} above minimum. If customer accepts, call negotiate_price_tool(equipment_id, 'accept_price').`;
        }
    }
    
    else {
        return `Invalid action. Use 'offer_discount' to lower price or 'accept_price' when customer agrees. Current price: $${state.current_price_offer}`;
    }
}

async function book_equipment_tool(equipment_id: string): Promise<string> {
    logger.info(`Attempting to book equipment: ${equipment_id}`);
    
    const success = update_equipment_status(equipment_id, "RENTED");
    
    if (success) {
        const equipment = get_equipment_by_id(equipment_id);
        return `Booking confirmed! 
Equipment: ${equipment!['Equipment Name']}
Pickup Location: ${equipment!['Storage Location']}
Status: RENTED

Please note pickup details and rental terms.`;
    } else {
        return `Sorry, equipment ${equipment_id} is no longer available. It may have been booked by another customer.`;
    }
}

async function get_current_stage_tool(): Promise<string> {
    return `Current Stage: ${state.stage}/7

Stage 1: Customer Verification - Get business license
Stage 2: Equipment Discovery - Find right equipment  
Stage 3: Site Safety Verification - Verify ONLY job site safety
Stage 4: Pricing Negotiation - Negotiate price within range
Stage 5: Operator Certification - Verify operator credentials
Stage 6: Insurance Verification - Verify insurance coverage
Stage 7: Booking Completion - Finalize rental

You are currently in Stage ${state.stage}.`;
}


async function move_to_next_stage_tool(): Promise<string>{

    if (state.stage < 7) {
        state.stage += 1;
        logger.info(`Moving to stage ${state.stage}`);
        return `Moved to Stage ${state.stage}. Continue with the next step in the rental process.`;
    } else {
        return "Already at the final stage (7). Complete the booking process.";
    }
}


async function verify_operator_credentials_tool(operator_license: string, certification_type: string): Promise<string> {
    logger.info(`Verifying operator credentials: ${operator_license} for ${certification_type}`);
    
    const is_valid = verify_operator_credentials(operator_license, certification_type);
    
    if (is_valid) {
        return `Operator credentials verified successfully for license ${operator_license} in ${certification_type}.`;
    } else {
        return `Operator credentials could not be verified for license ${operator_license} in ${certification_type}. Please check the license or contact support.`;
    }
}

async function verify_site_safety_tool(job_address: string, equipment_category: string, weight_class: string): Promise<string> {
    logger.info(`Verifying site safety at ${job_address} for ${equipment_category} (${weight_class})`);
    
    const is_valid = verify_site_safety(job_address, equipment_category, weight_class);
    
    if (is_valid) {
        return `Site safety verified for ${job_address}. The location can safely handle ${equipment_category} equipment (${weight_class}).`;
    } else {
        return `Site safety could not be verified for ${job_address}. Please ensure the location can safely handle ${equipment_category} equipment (${weight_class}) or contact support.`;
    }
}

async function verify_insurance_coverage_tool(policy_number: string, required_amount: number, equipment_value: number): Promise<string> {
    logger.info(`Verifying insurance coverage: ${policy_number}, required: $${required_amount.toLocaleString()}, equipment value: $${equipment_value.toLocaleString()}`);
    
    const is_valid = verify_insurance_coverage(policy_number, required_amount, equipment_value);
    
    if (is_valid) {
        return `Insurance policy ${policy_number} verified successfully. Coverage meets minimum requirements of $${required_amount.toLocaleString()}.`;
    } else {
        return `Insurance policy ${policy_number} could not be verified or does not meet minimum requirements of $${required_amount.toLocaleString()}. Please update your coverage.`;
    }
}

async function get_stage_instructions_tool(): Promise<string> {
    const stage_instructions: { [key: number]: string } = {
        1: `Stage 1 - Customer Verification:
- Ask for their business license number
- When they provide it, call verify_business_license_tool(license_number)
- IF tool returns "verified successfully", call move_to_next_stage_tool()
- IF verification fails, ask them to check the number or contact support`,
        
        2: `Stage 2 - Equipment Discovery:
- Ask what type of project they're working on and what they need
- Show available equipment that matches their needs
- When they ask about specific equipment, call get_equipment_details_tool(equipment_id)
- Help them narrow down to 1-2 options
- When they've selected equipment, call move_to_next_stage_tool()`,
        
        3: `Stage 3 - Site Safety Verification (SITE SAFETY ONLY - NOT OPERATOR OR INSURANCE):
- Confirm the selected equipment
- Ask for the job site address
- When they provide it, call verify_site_safety_tool(job_address, equipment_category, weight_class)
- Use the Category and Weight Class fields from the selected equipment
- IMMEDIATELY call move_to_next_stage_tool() after site safety is verified
- DO NOT ask about operator credentials - that comes in Stage 5
- DO NOT ask about insurance - that comes in Stage 6
- DO NOT discuss pricing - that comes in Stage 4`,
        
        4: `Stage 4 - Pricing Negotiation:
- Start by quoting ONLY the daily rate: "The daily rate is $[amount] per day"
- DO NOT mention minimum rate or max rate to the customer
- Listen to customer response:
  * IF customer says price is too high / wants discount / makes counter-offer:
    - Call negotiate_price_tool(equipment_id, "offer_discount") to get a lower price
    - Present the new price to the customer naturally
    - Repeat until customer accepts or you reach minimum
  * IF customer accepts the price (says yes/ok/that works/sounds good):
    - Call negotiate_price_tool(equipment_id, "accept_price") to lock in the price
    - Tool will automatically tell you to call move_to_next_stage_tool()
- Be persuasive but fair - try to close at a good price without immediately dropping to minimum`,
        
        5: `Stage 5 - Operator Certification:
- FIRST, inform the customer what credentials are required: "To operate this equipment, you'll need [certification_type from equipment's Operator Cert Required field]"
- THEN, ask ONLY for their certification number: "What is your certification number?"
- When they provide the certification number, call verify_operator_credentials_tool(operator_license, certification_type)
- IF tool returns "verified successfully", call move_to_next_stage_tool()
- IF verification fails, ask them to provide correct credentials`,
        
        6: `Stage 6 - Insurance Verification:
- FIRST, inform the customer of insurance requirements: "For this rental, you'll need insurance coverage of at least $[Min Insurance amount from equipment] to cover the equipment value"
- THEN, ask ONLY for their policy number: "What is your insurance policy number?"
- When they provide the policy number, call verify_insurance_coverage_tool(policy_number, required_amount, equipment_value)
- Use the EXACT "Min Insurance" value from the selected equipment's Google Sheets data for BOTH required_amount AND equipment_value
- DO NOT calculate or make up insurance values - use the exact value from the equipment data
- IF tool returns "verified successfully", call move_to_next_stage_tool()
- IF verification fails, ask them to update coverage`,
        
        7: `Stage 7 - Booking Completion:
- DO NOT call get_stage_instructions_tool() in this stage (save function calls for booking)
- IMMEDIATELY call book_equipment_tool(equipment_id) to finalize the rental
- THEN: Speak directly to confirm all details (equipment, price, pickup location, etc.)
- FINALLY: Ask if they have any questions, then call end_conversation_tool()
- Say "Thank you for choosing Metro Equipment Rentals!" at the end
- Thank the customer for their business`
    };
    
    return stage_instructions[state.stage] || "Unknown stage";
}

async function end_conversation_tool(): Promise<string> {
    logger.info("Marking conversation as complete");
    state.booking_completed = true;
    return `Rental process complete! Thank you for choosing Metro Equipment Rentals. 
You can now press Q to exit, or ask any follow-up questions if needed.`;
}




export default ConversationState;